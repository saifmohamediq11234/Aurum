import asyncio
import hashlib
import hmac
import json
import secrets
import uuid
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from fastapi import (
    Depends,
    FastAPI,
    File,
    Header,
    HTTPException,
    Query,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from sqlalchemy import and_, desc, func, inspect, or_, text
from sqlalchemy.orm import Session, joinedload

from database import BASE_DIR, SessionLocal, UPLOADS_DIR, engine, get_db
from filter import check_content
from models import (
    Base,
    Block,
    Comment,
    ConversationSetting,
    DirectMessage,
    Friendship,
    Group,
    GroupMember,
    GroupMessage,
    Notification,
    Poll,
    PollOption,
    PollVote,
    Post,
    PostBookmark,
    PostLike,
    User,
    iso_utc,
    utcnow,
)

FRONTEND_DIR = BASE_DIR.parent / "frontend"
ALLOWED_IMAGE_EXTS = {".webp", ".jpg", ".jpeg", ".png", ".gif"}
ALLOWED_AUDIO_EXTS = {".webm", ".ogg", ".mp3", ".wav", ".m4a", ".aac"}
MAX_UPLOAD_BYTES = 8 * 1024 * 1024  # 8 MB
SECURITY_QUESTIONS = {
    "favorite_number": "What is your favorite number?",
    "birth_city": "What city were you born in?",
    "secret_code_word": "What is your secret code word?",
    "first_school": "What was the name of your first school?",
    "first_pet": "What was the name of your first pet?",
    "childhood_nickname": "What was your childhood nickname?",
}
_SECURITY_QUESTION_ALIASES = {
    **{k.lower(): k for k in SECURITY_QUESTIONS},
    **{v.lower(): k for k, v in SECURITY_QUESTIONS.items()},
    "in what city were you born?": "birth_city",
}
SECURITY_ANSWER_HASH_ITERATIONS = 310_000


# ---------------------------------------------------------------------------
# WebSocket Connection Manager
# ---------------------------------------------------------------------------
class ConnectionManager:
    def __init__(self) -> None:
        self.active_connections: Dict[int, Set[WebSocket]] = {}

    def is_online(self, user_id: int) -> bool:
        return bool(self.active_connections.get(user_id))

    def online_user_ids(self) -> List[int]:
        return [uid for uid, conns in self.active_connections.items() if conns]

    async def connect(self, user_id: int, websocket: WebSocket) -> None:
        await websocket.accept()
        was_online = self.is_online(user_id)
        self.active_connections.setdefault(user_id, set()).add(websocket)
        if not was_online:
            await self.broadcast_all(
                {"type": "user_status", "user_id": user_id, "online": True}
            )

    async def disconnect(self, user_id: int, websocket: WebSocket) -> None:
        conns = self.active_connections.get(user_id)
        if conns:
            conns.discard(websocket)
            if not conns:
                self.active_connections.pop(user_id, None)
                await self.broadcast_all(
                    {"type": "user_status", "user_id": user_id, "online": False}
                )

    async def send_to_user(self, user_id: int, payload: Dict[str, Any]) -> None:
        conns = list(self.active_connections.get(user_id, set()))
        dead: List[WebSocket] = []
        for ws in conns:
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            await self.disconnect(user_id, ws)

    async def send_to_users(self, user_ids: List[int], payload: Dict[str, Any]) -> None:
        for uid in set(user_ids):
            await self.send_to_user(uid, payload)

    async def broadcast_all(
        self, payload: Dict[str, Any], exclude_user_ids: Optional[Set[int]] = None
    ) -> None:
        excluded = exclude_user_ids or set()
        for uid in list(self.active_connections.keys()):
            if uid not in excluded:
                await self.send_to_user(uid, payload)


manager = ConnectionManager()


# ---------------------------------------------------------------------------
# Background Expiration Task for Disappearing 30s Messages
# ---------------------------------------------------------------------------
async def _cleanup_expired_messages_loop() -> None:
    while True:
        try:
            await asyncio.sleep(1)
            now = utcnow()
            db = SessionLocal()
            try:
                expired = (
                    db.query(DirectMessage)
                    .filter(
                        DirectMessage.expires_at.isnot(None),
                        DirectMessage.expires_at <= now,
                    )
                    .all()
                )
                if expired:
                    pair_map: Dict[tuple[int, int], List[int]] = {}
                    for msg in expired:
                        pair = (msg.sender_id, msg.receiver_id)
                        pair_map.setdefault(pair, []).append(msg.id)
                        db.delete(msg)
                    db.commit()
                    for (sender_id, receiver_id), ids in pair_map.items():
                        payload = {
                            "type": "messages_expired",
                            "message_ids": ids,
                            "peer_a": sender_id,
                            "peer_b": receiver_id,
                        }
                        await manager.send_to_users([sender_id, receiver_id], payload)
            finally:
                db.close()
        except asyncio.CancelledError:
            break
        except Exception:
            # Never crash the background expiration loop
            await asyncio.sleep(2)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    Base.metadata.create_all(bind=engine)
    _run_db_migrations()
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    cleanup_task = asyncio.create_task(_cleanup_expired_messages_loop())
    try:
        yield
    finally:
        cleanup_task.cancel()
        try:
            await cleanup_task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="Aurum Network API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Pydantic Request Schemas
# ---------------------------------------------------------------------------
class EnterRequest(BaseModel):
    nickname: str = Field(..., min_length=2, max_length=32)
    recovery_code: Optional[str] = None
    security_question: Optional[str] = Field(None, max_length=120)
    security_answer: Optional[str] = Field(None, max_length=128)
    agreed_rules: bool = False


class RecoverAccountRequest(BaseModel):
    nickname: str = Field(..., min_length=2, max_length=32)
    security_question: Optional[str] = Field(None, max_length=120)
    security_answer: str = Field(..., min_length=1, max_length=128)
    agreed_rules: bool = True


class CreatePostRequest(BaseModel):
    content: str = ""
    image_url: Optional[str] = None
    poll_question: Optional[str] = None
    poll_options: Optional[List[str]] = None
    shared_post_id: Optional[int] = None
    is_anonymous: bool = False


class UpdatePostRequest(BaseModel):
    content: str = Field("", max_length=5000)


class CommentRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=2000)


class VoteRequest(BaseModel):
    option_id: int


class UpdateProfileRequest(BaseModel):
    nickname: Optional[str] = None
    bio: Optional[str] = None
    avatar_url: Optional[str] = None
    security_question: Optional[str] = Field(None, max_length=120)
    security_answer: Optional[str] = Field(None, max_length=128)


class DirectMessageRequest(BaseModel):
    content: str = ""
    image_url: Optional[str] = None
    audio_url: Optional[str] = None
    reply_to_id: Optional[int] = None
    is_disappearing: Optional[bool] = None


class DisappearingToggleRequest(BaseModel):
    enabled: bool


class CreateGroupRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=80)
    description: str = ""
    cover_image_url: Optional[str] = None
    group_type: str = "public"


class GroupMessageRequest(BaseModel):
    content: str = ""
    image_url: Optional[str] = None
    audio_url: Optional[str] = None
    reply_to_id: Optional[int] = None


class ReadNotificationsRequest(BaseModel):
    notification_id: Optional[int] = None


# ---------------------------------------------------------------------------
# Auth & Serialization Helpers
# ---------------------------------------------------------------------------
def _run_db_migrations() -> None:
    """Safely add new columns to existing SQLite tables without losing existing records."""
    if engine.dialect.name != "sqlite":
        return
    migrations = {
        "users": [
            ("security_question", "VARCHAR(120)"),
            ("security_answer_hash", "VARCHAR(256)"),
        ],
        "posts": [
            ("is_anonymous", "BOOLEAN NOT NULL DEFAULT 0"),
            ("updated_at", "DATETIME"),
        ],
        "comments": [
            ("updated_at", "DATETIME"),
        ],
        "direct_messages": [
            ("audio_url", "VARCHAR(512)"),
            ("reply_to_id", "INTEGER"),
            ("reply_to_snapshot", "TEXT"),
        ],
        "groups": [
            ("pinned_message_id", "INTEGER"),
        ],
        "group_messages": [
            ("audio_url", "VARCHAR(512)"),
            ("reply_to_id", "INTEGER"),
            ("reply_to_snapshot", "TEXT"),
        ],
    }
    with engine.begin() as connection:
        existing_tables = set(inspect(connection).get_table_names())
        for table_name, cols in migrations.items():
            if table_name not in existing_tables:
                continue
            existing_cols = {c["name"] for c in inspect(connection).get_columns(table_name)}
            for col_name, col_ddl in cols:
                if col_name not in existing_cols:
                    connection.execute(text(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_ddl}"))


def _resolve_security_question_key(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    cleaned = value.strip()
    return _SECURITY_QUESTION_ALIASES.get(cleaned.lower())


def _normalize_security_answer(answer: str) -> str:
    return " ".join(answer.split()).casefold()


def _hash_security_answer(answer: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        _normalize_security_answer(answer).encode("utf-8"),
        salt,
        SECURITY_ANSWER_HASH_ITERATIONS,
    )
    return f"pbkdf2_sha256${SECURITY_ANSWER_HASH_ITERATIONS}${salt.hex()}${digest.hex()}"


def _verify_security_answer(answer: str, stored_hash: Optional[str]) -> bool:
    if not stored_hash:
        return False
    try:
        algorithm, iterations_text, salt_hex, digest_hex = stored_hash.split("$", 3)
        if algorithm != "pbkdf2_sha256":
            return False
        iterations = int(iterations_text)
        if iterations != SECURITY_ANSWER_HASH_ITERATIONS:
            return False
        expected = bytes.fromhex(digest_hex)
        actual = hashlib.pbkdf2_hmac(
            "sha256",
            _normalize_security_answer(answer).encode("utf-8"),
            bytes.fromhex(salt_hex),
            iterations,
        )
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


def _extract_token(
    authorization: Optional[str] = Header(default=None),
    x_session_token: Optional[str] = Header(default=None),
) -> Optional[str]:
    if x_session_token:
        return x_session_token.strip()
    if authorization and authorization.lower().startswith("bearer "):
        return authorization[7:].strip()
    return None


def get_current_user(
    authorization: Optional[str] = Header(default=None),
    x_session_token: Optional[str] = Header(default=None),
    db: Session = Depends(get_db),
) -> User:
    token = _extract_token(authorization, x_session_token)
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Please enter via the welcome gate.",
        )
    user = db.query(User).filter(User.session_token == token).first()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired session token.",
        )
    return user


def _generate_recovery_code(db: Session) -> str:
    for _ in range(50):
        code = f"BG-{secrets.randbelow(9000) + 1000}"
        if not db.query(User.id).filter(User.recovery_code == code).first():
            return code
    return f"BG-{secrets.token_hex(3).upper()}"


def _compute_rank(total_activity: int) -> Dict[str, Any]:
    if total_activity >= 50:
        return {"label": "Golden Circle", "tier": "golden-circle", "score": total_activity}
    if total_activity >= 10:
        return {"label": "Active Voice", "tier": "active-voice", "score": total_activity}
    return {"label": "Newcomer", "tier": "newcomer", "score": total_activity}


def _get_activity_counts(db: Session, user_ids: Set[int]) -> Dict[int, int]:
    clean_ids = {uid for uid in user_ids if uid is not None}
    if not clean_ids:
        return {}
    counts: Dict[int, int] = {uid: 0 for uid in clean_ids}
    post_rows = (
        db.query(Post.user_id, func.count(Post.id))
        .filter(Post.user_id.in_(clean_ids))
        .group_by(Post.user_id)
        .all()
    )
    for uid, cnt in post_rows:
        counts[uid] = counts.get(uid, 0) + int(cnt or 0)
    comment_rows = (
        db.query(Comment.user_id, func.count(Comment.id))
        .filter(Comment.user_id.in_(clean_ids))
        .group_by(Comment.user_id)
        .all()
    )
    for uid, cnt in comment_rows:
        counts[uid] = counts.get(uid, 0) + int(cnt or 0)
    return counts


def _serialize_anonymous_author() -> Dict[str, Any]:
    return {
        "id": None,
        "nickname": "Anonymous Member",
        "avatar_url": None,
        "bio": "",
        "online": False,
        "created_at": None,
        "last_seen": None,
        "is_anonymous": True,
        "rank": None,
    }


def _serialize_user_public(
    user: User,
    rank_counts: Optional[Dict[int, int]] = None,
    db: Optional[Session] = None,
) -> Dict[str, Any]:
    if rank_counts is not None and user.id in rank_counts:
        activity = rank_counts[user.id]
    elif db is not None:
        activity = _get_activity_counts(db, {user.id}).get(user.id, 0)
    else:
        activity = 0
    return {
        "id": user.id,
        "nickname": user.nickname,
        "avatar_url": user.avatar_url,
        "bio": user.bio or "",
        "online": manager.is_online(user.id),
        "created_at": iso_utc(user.created_at),
        "last_seen": iso_utc(user.last_seen),
        "rank": _compute_rank(activity),
    }


def _serialize_user_private(
    user: User,
    rank_counts: Optional[Dict[int, int]] = None,
    db: Optional[Session] = None,
) -> Dict[str, Any]:
    data = _serialize_user_public(user, rank_counts=rank_counts, db=db)
    data["recovery_code"] = user.recovery_code
    data["security_question"] = user.security_question
    data["security_question_text"] = SECURITY_QUESTIONS.get(user.security_question or "", "")
    data["has_security_question"] = bool(user.security_question and user.security_answer_hash)
    return data


def _get_blocked_ids(db: Session, user_id: int) -> Set[int]:
    rows = db.query(Block.blocked_id).filter(Block.blocker_id == user_id).all()
    return {r[0] for r in rows}


def _get_blockers_of(db: Session, user_id: int) -> Set[int]:
    rows = db.query(Block.blocker_id).filter(Block.blocked_id == user_id).all()
    return {r[0] for r in rows}


def _is_blocked_either_way(db: Session, user_a: int, user_b: int) -> bool:
    return (
        db.query(Block.id)
        .filter(
            or_(
                and_(Block.blocker_id == user_a, Block.blocked_id == user_b),
                and_(Block.blocker_id == user_b, Block.blocked_id == user_a),
            )
        )
        .first()
        is not None
    )


def _friendship_status(db: Session, me_id: int, other_id: int) -> str:
    row = (
        db.query(Friendship)
        .filter(
            or_(
                and_(Friendship.requester_id == me_id, Friendship.addressee_id == other_id),
                and_(Friendship.requester_id == other_id, Friendship.addressee_id == me_id),
            )
        )
        .first()
    )
    if not row:
        return "none"
    if row.status == "accepted":
        return "friends"
    return "pending_sent" if row.requester_id == me_id else "pending_received"


async def _create_notification(
    db: Session,
    recipient_id: int,
    actor: User,
    notif_type: str,
    message: str,
    link: str = "home.html",
    ref_id: Optional[int] = None,
) -> Optional[Notification]:
    if recipient_id == actor.id:
        return None
    if _is_blocked_either_way(db, recipient_id, actor.id):
        return None
    notif = Notification(
        user_id=recipient_id,
        actor_id=actor.id,
        notif_type=notif_type,
        message=message,
        link=link,
        ref_id=ref_id,
    )
    db.add(notif)
    db.commit()
    db.refresh(notif)
    unread_count = (
        db.query(func.count(Notification.id))
        .filter(Notification.user_id == recipient_id, Notification.is_read.is_(False))
        .scalar()
        or 0
    )
    await manager.send_to_user(
        recipient_id,
        {
            "type": "notification",
            "unread_count": unread_count,
            "notification": {
                "id": notif.id,
                "notif_type": notif.notif_type,
                "message": notif.message,
                "link": notif.link,
                "ref_id": notif.ref_id,
                "is_read": notif.is_read,
                "created_at": iso_utc(notif.created_at),
                "actor": _serialize_user_public(actor),
            },
        },
    )
    return notif


def _serialize_poll(poll: Optional[Poll], viewer_id: int) -> Optional[Dict[str, Any]]:
    if not poll:
        return None
    total_votes = len(poll.votes)
    option_counts: Dict[int, int] = {opt.id: 0 for opt in poll.options}
    user_vote_option_id: Optional[int] = None
    for v in poll.votes:
        if v.option_id in option_counts:
            option_counts[v.option_id] += 1
        if v.user_id == viewer_id:
            user_vote_option_id = v.option_id

    options_data = []
    for opt in sorted(poll.options, key=lambda o: o.position):
        count = option_counts.get(opt.id, 0)
        pct = round((count / total_votes) * 100) if total_votes > 0 else 0
        options_data.append(
            {
                "id": opt.id,
                "text": opt.text,
                "votes_count": count,
                "percentage": pct,
            }
        )
    return {
        "id": poll.id,
        "question": poll.question,
        "total_votes": total_votes,
        "user_vote_option_id": user_vote_option_id,
        "options": options_data,
    }


def _serialize_comment(
    comment: Comment,
    rank_counts: Optional[Dict[int, int]] = None,
    db: Optional[Session] = None,
) -> Dict[str, Any]:
    return {
        "id": comment.id,
        "post_id": comment.post_id,
        "content": comment.content,
        "created_at": iso_utc(comment.created_at),
        "updated_at": iso_utc(comment.updated_at),
        "author": _serialize_user_public(comment.author, rank_counts=rank_counts, db=db),
    }


def _collect_post_user_ids(posts: List[Post]) -> Set[int]:
    uids: Set[int] = set()
    for p in posts:
        if not p.is_anonymous and p.user_id:
            uids.add(p.user_id)
        for c in p.comments:
            if c.user_id:
                uids.add(c.user_id)
        if p.shared_post and not p.shared_post.is_anonymous and p.shared_post.user_id:
            uids.add(p.shared_post.user_id)
    return uids


def _serialize_post(
    db: Session,
    post: Post,
    viewer_id: int,
    blocked_ids: Set[int],
    rank_counts: Optional[Dict[int, int]] = None,
) -> Dict[str, Any]:
    if rank_counts is None:
        rank_counts = _get_activity_counts(db, _collect_post_user_ids([post]))

    likes_count = len(post.likes)
    liked_by_me = any(l.user_id == viewer_id for l in post.likes)
    bookmarked_by_me = any(b.user_id == viewer_id for b in post.bookmarks)
    visible_comments = [
        _serialize_comment(c, rank_counts=rank_counts, db=db)
        for c in sorted(post.comments, key=lambda c: c.created_at)
        if c.user_id not in blocked_ids
    ]
    shares_count = (
        db.query(func.count(Post.id))
        .filter(Post.shared_post_id == post.id)
        .scalar()
        or 0
    )

    embedded_shared = None
    if post.shared_post is not None:
        orig = post.shared_post
        if orig.user_id not in blocked_ids:
            orig_anon = bool(orig.is_anonymous)
            embedded_shared = {
                "id": orig.id,
                "content": orig.content,
                "image_url": orig.image_url,
                "is_anonymous": orig_anon,
                "created_at": iso_utc(orig.created_at),
                "author": (
                    _serialize_anonymous_author()
                    if orig_anon
                    else _serialize_user_public(orig.author, rank_counts=rank_counts, db=db)
                ),
                "poll": _serialize_poll(orig.poll, viewer_id),
            }
    elif post.shared_snapshot:
        try:
            snap = json.loads(post.shared_snapshot)
            if snap.get("author_id") not in blocked_ids:
                embedded_shared = dict(snap)
                if embedded_shared.get("is_anonymous"):
                    embedded_shared.pop("author_id", None)
                    embedded_shared["author"] = _serialize_anonymous_author()
        except Exception:
            embedded_shared = None

    poll_data = _serialize_poll(post.poll, viewer_id)
    poll_votes = poll_data["total_votes"] if poll_data else 0
    trending_score = likes_count * 2 + len(visible_comments) * 3 + shares_count * 4 + poll_votes

    is_anon = bool(post.is_anonymous)
    author_data = (
        _serialize_anonymous_author()
        if is_anon
        else _serialize_user_public(post.author, rank_counts=rank_counts, db=db)
    )

    return {
        "id": post.id,
        "content": post.content,
        "image_url": post.image_url,
        "is_anonymous": is_anon,
        "is_mine": post.user_id == viewer_id,
        "created_at": iso_utc(post.created_at),
        "updated_at": iso_utc(post.updated_at),
        "author": author_data,
        "likes_count": likes_count,
        "liked_by_me": liked_by_me,
        "bookmarked_by_me": bookmarked_by_me,
        "comments": visible_comments,
        "comments_count": len(visible_comments),
        "shares_count": shares_count,
        "shared_post_id": post.shared_post_id,
        "shared_post": embedded_shared,
        "poll": poll_data,
        "trending_score": trending_score,
    }


def _load_post_full(db: Session, post_id: int) -> Optional[Post]:
    return (
        db.query(Post)
        .options(
            joinedload(Post.author),
            joinedload(Post.likes),
            joinedload(Post.bookmarks),
            joinedload(Post.comments).joinedload(Comment.author),
            joinedload(Post.poll).joinedload(Poll.options),
            joinedload(Post.poll).joinedload(Poll.votes),
            joinedload(Post.shared_post).joinedload(Post.author),
            joinedload(Post.shared_post).joinedload(Post.poll).joinedload(Poll.options),
            joinedload(Post.shared_post).joinedload(Post.poll).joinedload(Poll.votes),
        )
        .filter(Post.id == post_id)
        .first()
    )


def _parse_reply_snapshot(raw: Optional[str]) -> Optional[Dict[str, Any]]:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except Exception:
        return None


def _serialize_dm(msg: DirectMessage) -> Dict[str, Any]:
    remaining: Optional[int] = None
    if msg.expires_at is not None:
        delta = (msg.expires_at - utcnow()).total_seconds()
        remaining = max(0, int(round(delta)))
    return {
        "id": msg.id,
        "sender_id": msg.sender_id,
        "receiver_id": msg.receiver_id,
        "content": msg.content,
        "image_url": msg.image_url,
        "audio_url": msg.audio_url,
        "reply_to_id": msg.reply_to_id,
        "reply_to": _parse_reply_snapshot(msg.reply_to_snapshot),
        "is_disappearing": msg.is_disappearing,
        "expires_at": iso_utc(msg.expires_at),
        "remaining_seconds": remaining,
        "is_read": msg.is_read,
        "created_at": iso_utc(msg.created_at),
    }


def _purge_expired_dms(db: Session) -> None:
    now = utcnow()
    db.query(DirectMessage).filter(
        DirectMessage.expires_at.isnot(None), DirectMessage.expires_at <= now
    ).delete(synchronize_session=False)
    db.commit()


def _get_conv_disappearing(db: Session, user_a: int, user_b: int) -> bool:
    low, high = min(user_a, user_b), max(user_a, user_b)
    setting = (
        db.query(ConversationSetting)
        .filter(
            ConversationSetting.user_low_id == low,
            ConversationSetting.user_high_id == high,
        )
        .first()
    )
    return bool(setting.disappearing_enabled) if setting else False


# ---------------------------------------------------------------------------
# Entry Gate & Auth Routes
# ---------------------------------------------------------------------------
def _perform_account_recovery(
    payload: RecoverAccountRequest,
    db: Session,
    require_agreed_rules: bool = True,
) -> Dict[str, Any]:
    if require_agreed_rules and not payload.agreed_rules:
        raise HTTPException(
            status_code=400,
            detail="You must agree to the Platform Rules before entering.",
        )

    nickname_lower = payload.nickname.strip().lower()
    existing = db.query(User).filter(User.nickname_lower == nickname_lower).first()
    if not existing or not existing.security_answer_hash or not existing.security_question:
        raise HTTPException(
            status_code=401,
            detail="Invalid nickname, security question, or answer.",
        )

    if payload.security_question:
        q_key = _resolve_security_question_key(payload.security_question)
        if not q_key or existing.security_question != q_key:
            raise HTTPException(
                status_code=401,
                detail="Invalid nickname, security question, or answer.",
            )

    answer = _normalize_security_answer(payload.security_answer)
    if not _verify_security_answer(answer, existing.security_answer_hash):
        raise HTTPException(
            status_code=401,
            detail="Invalid nickname, security question, or answer.",
        )

    existing.last_seen = utcnow()
    db.commit()
    db.refresh(existing)
    return {
        "ok": True,
        "token": existing.session_token,
        "recovery_code": existing.recovery_code,
        "user": _serialize_user_private(existing, db=db),
    }


@app.post("/api/auth/enter")
def enter_platform(payload: EnterRequest, db: Session = Depends(get_db)):
    if not payload.agreed_rules:
        raise HTTPException(
            status_code=400,
            detail="You must agree to the Platform Rules before entering.",
        )

    nickname = payload.nickname.strip()
    if len(nickname) < 2 or len(nickname) > 32:
        raise HTTPException(
            status_code=400, detail="Nickname must be between 2 and 32 characters."
        )
    allowed, reason = check_content(nickname)
    if not allowed:
        raise HTTPException(status_code=400, detail=reason)

    nickname_lower = nickname.lower()
    existing = db.query(User).filter(User.nickname_lower == nickname_lower).first()
    recovery_code_input = (payload.recovery_code or "").strip().upper()

    if recovery_code_input:
        if not existing or existing.recovery_code.upper() != recovery_code_input:
            raise HTTPException(
                status_code=401,
                detail="Invalid nickname or recovery code. Please check and try again.",
            )
        existing.last_seen = utcnow()
        db.commit()
        db.refresh(existing)
        return {
            "is_new": False,
            "token": existing.session_token,
            "recovery_code": existing.recovery_code,
            "user": _serialize_user_private(existing, db=db),
        }

    if existing:
        raise HTTPException(
            status_code=409,
            detail="This nickname is already registered. Use your Recovery Code or Forgot Recovery Code? to access it.",
        )

    question_key = _resolve_security_question_key(payload.security_question)
    if not question_key or question_key not in SECURITY_QUESTIONS:
        raise HTTPException(status_code=400, detail="Choose a security question to protect your account.")
    security_answer = _normalize_security_answer(payload.security_answer or "")
    if len(security_answer) < 2:
        raise HTTPException(status_code=400, detail="Your security answer must be at least 2 characters.")

    new_code = _generate_recovery_code(db)
    token = secrets.token_urlsafe(32)
    user = User(
        nickname=nickname,
        nickname_lower=nickname_lower,
        recovery_code=new_code,
        security_question=question_key,
        security_answer_hash=_hash_security_answer(security_answer),
        session_token=token,
        bio="",
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    return {
        "is_new": True,
        "token": user.session_token,
        "recovery_code": user.recovery_code,
        "user": _serialize_user_private(user, db=db),
    }


@app.get("/api/auth/security-question")
def lookup_security_question(
    nickname: str = Query(default="", min_length=1, max_length=32),
    db: Session = Depends(get_db),
):
    nickname_lower = nickname.strip().lower()
    user = db.query(User).filter(User.nickname_lower == nickname_lower).first()
    if not user or not user.security_question or not user.security_answer_hash:
        return {"found": bool(user), "has_question": False, "question_key": None, "question_text": None}
    return {
        "found": True,
        "has_question": True,
        "question_key": user.security_question,
        "question_text": SECURITY_QUESTIONS.get(user.security_question, user.security_question),
    }


@app.post("/api/recover-account")
def recover_account_alias(payload: RecoverAccountRequest, db: Session = Depends(get_db)):
    return _perform_account_recovery(payload, db, require_agreed_rules=False)


@app.post("/api/auth/recover")
def recover_account(payload: RecoverAccountRequest, db: Session = Depends(get_db)):
    return _perform_account_recovery(payload, db, require_agreed_rules=True)


@app.get("/api/auth/me")
def get_me(me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    me.last_seen = utcnow()
    db.commit()

    unread_notifications = (
        db.query(func.count(Notification.id))
        .filter(Notification.user_id == me.id, Notification.is_read.is_(False))
        .scalar()
        or 0
    )
    _purge_expired_dms(db)
    unread_messages = (
        db.query(func.count(DirectMessage.id))
        .filter(DirectMessage.receiver_id == me.id, DirectMessage.is_read.is_(False))
        .scalar()
        or 0
    )
    blocked_ids = list(_get_blocked_ids(db, me.id))

    return {
        "user": _serialize_user_private(me, db=db),
        "unread_notifications": unread_notifications,
        "unread_messages": unread_messages,
        "blocked_ids": blocked_ids,
        "online_user_ids": manager.online_user_ids(),
    }


@app.post("/api/auth/logout")
def logout(me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    me.last_seen = utcnow()
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------------------
# File Upload Route (Images & Audio Voice Notes)
# ---------------------------------------------------------------------------
@app.post("/api/upload")
async def upload_media(
    file: UploadFile = File(...),
    _me: User = Depends(get_current_user),
):
    ext = Path(file.filename or "").suffix.lower()
    base_mime = (file.content_type or "").split(";")[0].strip().lower()

    image_mime_map = {
        "image/webp": ".webp",
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/png": ".png",
        "image/gif": ".gif",
    }
    audio_mime_map = {
        "audio/webm": ".webm",
        "video/webm": ".webm",
        "audio/ogg": ".ogg",
        "application/ogg": ".ogg",
        "audio/mpeg": ".mp3",
        "audio/mp3": ".mp3",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
        "audio/wave": ".wav",
        "audio/mp4": ".m4a",
        "audio/m4a": ".m4a",
        "audio/x-m4a": ".m4a",
        "audio/aac": ".aac",
    }

    media_type = "image"
    if ext in ALLOWED_IMAGE_EXTS:
        media_type = "image"
    elif ext in ALLOWED_AUDIO_EXTS:
        media_type = "audio"
    elif base_mime in image_mime_map:
        ext = image_mime_map[base_mime]
        media_type = "image"
    elif base_mime in audio_mime_map:
        ext = audio_mime_map[base_mime]
        media_type = "audio"
    else:
        raise HTTPException(
            status_code=400,
            detail="Unsupported media format. Upload WebP/JPEG/PNG/GIF images or WebM/OGG/MP3/WAV/M4A audio.",
        )

    raw = await file.read()
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="Uploaded file exceeds 8 MB limit.")
    if not raw:
        raise HTTPException(status_code=400, detail="Empty file uploaded.")

    filename = f"{uuid.uuid4().hex}{ext}"
    dest = UPLOADS_DIR / filename
    dest.write_bytes(raw)
    return {"url": f"/uploads/{filename}", "media_type": media_type}


# ---------------------------------------------------------------------------
# Feed, Posts, Comments & Bookmarks Routes
# ---------------------------------------------------------------------------
@app.get("/api/posts")
def list_posts(
    sort: str = Query(default="latest"),
    limit: int = Query(default=50, ge=1, le=100),
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    blocked_ids = _get_blocked_ids(db, me.id)
    query = (
        db.query(Post)
        .options(
            joinedload(Post.author),
            joinedload(Post.likes),
            joinedload(Post.bookmarks),
            joinedload(Post.comments).joinedload(Comment.author),
            joinedload(Post.poll).joinedload(Poll.options),
            joinedload(Post.poll).joinedload(Poll.votes),
            joinedload(Post.shared_post).joinedload(Post.author),
            joinedload(Post.shared_post).joinedload(Post.poll).joinedload(Poll.options),
            joinedload(Post.shared_post).joinedload(Post.poll).joinedload(Poll.votes),
        )
        .order_by(desc(Post.created_at))
        .limit(limit)
    )
    posts = [p for p in query.all() if p.user_id not in blocked_ids]
    rank_counts = _get_activity_counts(db, _collect_post_user_ids(posts))
    items = [
        _serialize_post(db, p, me.id, blocked_ids, rank_counts=rank_counts)
        for p in posts
    ]
    if sort == "trending":
        items.sort(key=lambda x: (x["trending_score"], x["created_at"]), reverse=True)
    return {"posts": items}


@app.post("/api/posts")
async def create_post(
    payload: CreatePostRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    content = (payload.content or "").strip()
    poll_question = (payload.poll_question or "").strip()
    poll_options = [o.strip() for o in (payload.poll_options or []) if o and o.strip()]

    if not content and not payload.image_url and not poll_question and not payload.shared_post_id:
        raise HTTPException(
            status_code=400,
            detail="Post cannot be empty. Add text, an image, or a poll.",
        )

    for text_part in [content, poll_question, *poll_options]:
        allowed, reason = check_content(text_part)
        if not allowed:
            raise HTTPException(status_code=400, detail=reason)

    if poll_question and (len(poll_options) < 2 or len(poll_options) > 4):
        raise HTTPException(
            status_code=400, detail="Polls must have between 2 and 4 options."
        )

    shared_post_id = payload.shared_post_id
    shared_snapshot = None
    target_original: Optional[Post] = None
    if shared_post_id is not None:
        target_original = _load_post_full(db, shared_post_id)
        if not target_original:
            raise HTTPException(status_code=404, detail="Post to share was not found.")
        root = target_original.shared_post if target_original.shared_post else target_original
        shared_post_id = root.id
        root_anon = bool(root.is_anonymous)
        shared_snapshot = json.dumps(
            {
                "id": root.id,
                "author_id": root.author.id,
                "is_anonymous": root_anon,
                "content": root.content,
                "image_url": root.image_url,
                "created_at": iso_utc(root.created_at),
                "author": (
                    _serialize_anonymous_author()
                    if root_anon
                    else _serialize_user_public(root.author, db=db)
                ),
            }
        )

    post = Post(
        user_id=me.id,
        content=content,
        image_url=payload.image_url,
        shared_post_id=shared_post_id,
        shared_snapshot=shared_snapshot,
        is_anonymous=bool(payload.is_anonymous),
    )
    db.add(post)
    db.flush()

    if poll_question:
        poll = Poll(post_id=post.id, question=poll_question)
        db.add(poll)
        db.flush()
        for idx, opt_text in enumerate(poll_options):
            db.add(PollOption(poll_id=poll.id, text=opt_text, position=idx))

    db.commit()
    full_post = _load_post_full(db, post.id)
    serialized_for_me = _serialize_post(db, full_post, me.id, set())
    serialized_for_others = {**serialized_for_me, "is_mine": False}

    blockers = _get_blockers_of(db, me.id)
    await manager.broadcast_all(
        {"type": "new_post", "post": serialized_for_others},
        exclude_user_ids=blockers | {me.id},
    )
    await manager.send_to_user(
        me.id, {"type": "new_post", "post": serialized_for_me}
    )

    if target_original and target_original.user_id != me.id:
        sharer_label = "Anonymous Member" if post.is_anonymous else me.nickname
        await _create_notification(
            db,
            recipient_id=target_original.user_id,
            actor=me,
            notif_type="share",
            message=f"{sharer_label} shared your post",
            link=f"home.html#post-{post.id}",
            ref_id=post.id,
        )

    return {"post": serialized_for_me}


@app.put("/api/posts/{post_id}")
async def update_post(
    post_id: int,
    payload: UpdatePostRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    post = _load_post_full(db, post_id)
    if not post:
        raise HTTPException(status_code=404, detail="Post not found.")
    if post.user_id != me.id:
        raise HTTPException(status_code=403, detail="You can only edit your own posts.")

    content = (payload.content or "").strip()
    if not content and not post.image_url and not post.poll and not post.shared_post_id:
        raise HTTPException(status_code=400, detail="Post content cannot be empty.")

    allowed, reason = check_content(content)
    if not allowed:
        raise HTTPException(status_code=400, detail=reason)

    post.content = content
    post.updated_at = utcnow()
    db.commit()

    full_post = _load_post_full(db, post_id)
    serialized = _serialize_post(db, full_post, me.id, set())
    await manager.broadcast_all(
        {
            "type": "post_updated",
            "post_id": post_id,
            "content": post.content,
            "updated_at": iso_utc(post.updated_at),
        }
    )
    return {"post": serialized}


@app.delete("/api/posts/{post_id}")
async def delete_post(
    post_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    post = db.query(Post).filter(Post.id == post_id).first()
    if not post:
        raise HTTPException(status_code=404, detail="Post not found.")
    if post.user_id != me.id:
        raise HTTPException(status_code=403, detail="You can only delete your own posts.")
    db.delete(post)
    db.commit()
    await manager.broadcast_all({"type": "post_deleted", "post_id": post_id})
    return {"ok": True}


@app.post("/api/posts/{post_id}/bookmark")
def toggle_bookmark(
    post_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    post = db.query(Post).filter(Post.id == post_id).first()
    if not post:
        raise HTTPException(status_code=404, detail="Post not found.")
    if _is_blocked_either_way(db, me.id, post.user_id):
        raise HTTPException(status_code=403, detail="Action unavailable due to block settings.")

    existing = (
        db.query(PostBookmark)
        .filter(PostBookmark.post_id == post_id, PostBookmark.user_id == me.id)
        .first()
    )
    if existing:
        db.delete(existing)
        bookmarked = False
    else:
        db.add(PostBookmark(post_id=post_id, user_id=me.id))
        bookmarked = True
    db.commit()
    return {"bookmarked": bookmarked, "post_id": post_id}


@app.get("/api/bookmarks")
def list_bookmarks(
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    blocked_ids = _get_blocked_ids(db, me.id)
    rows = (
        db.query(PostBookmark)
        .options(
            joinedload(PostBookmark.post).joinedload(Post.author),
            joinedload(PostBookmark.post).joinedload(Post.likes),
            joinedload(PostBookmark.post).joinedload(Post.bookmarks),
            joinedload(PostBookmark.post).joinedload(Post.comments).joinedload(Comment.author),
            joinedload(PostBookmark.post).joinedload(Post.poll).joinedload(Poll.options),
            joinedload(PostBookmark.post).joinedload(Post.poll).joinedload(Poll.votes),
            joinedload(PostBookmark.post).joinedload(Post.shared_post).joinedload(Post.author),
        )
        .filter(PostBookmark.user_id == me.id)
        .order_by(desc(PostBookmark.created_at))
        .all()
    )
    posts = [r.post for r in rows if r.post and r.post.user_id not in blocked_ids]
    rank_counts = _get_activity_counts(db, _collect_post_user_ids(posts))
    return {
        "posts": [
            _serialize_post(db, p, me.id, blocked_ids, rank_counts=rank_counts)
            for p in posts
        ]
    }


@app.post("/api/posts/{post_id}/like")
async def toggle_like(
    post_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    post = db.query(Post).options(joinedload(Post.author)).filter(Post.id == post_id).first()
    if not post:
        raise HTTPException(status_code=404, detail="Post not found.")
    if _is_blocked_either_way(db, me.id, post.user_id):
        raise HTTPException(status_code=403, detail="Action unavailable due to block settings.")

    existing = (
        db.query(PostLike)
        .filter(PostLike.post_id == post_id, PostLike.user_id == me.id)
        .first()
    )
    if existing:
        db.delete(existing)
        liked = False
    else:
        db.add(PostLike(post_id=post_id, user_id=me.id))
        liked = True
    db.commit()

    likes_count = (
        db.query(func.count(PostLike.id)).filter(PostLike.post_id == post_id).scalar() or 0
    )
    await manager.broadcast_all(
        {
            "type": "post_liked",
            "post_id": post_id,
            "likes_count": likes_count,
            "user_id": me.id,
            "liked": liked,
        }
    )

    if liked and post.user_id != me.id:
        await _create_notification(
            db,
            recipient_id=post.user_id,
            actor=me,
            notif_type="like",
            message=f"{me.nickname} liked your post",
            link=f"home.html#post-{post.id}",
            ref_id=post.id,
        )

    return {"liked": liked, "likes_count": likes_count}


@app.post("/api/posts/{post_id}/comments")
async def add_comment(
    post_id: int,
    payload: CommentRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    content = payload.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Comment cannot be empty.")

    allowed, reason = check_content(content)
    if not allowed:
        raise HTTPException(status_code=400, detail=reason)

    post = db.query(Post).filter(Post.id == post_id).first()
    if not post:
        raise HTTPException(status_code=404, detail="Post not found.")
    if _is_blocked_either_way(db, me.id, post.user_id):
        raise HTTPException(status_code=403, detail="Action unavailable due to block settings.")

    comment = Comment(post_id=post_id, user_id=me.id, content=content)
    db.add(comment)
    db.commit()
    db.refresh(comment)
    comment.author = me

    serialized = _serialize_comment(comment, db=db)
    blockers = _get_blockers_of(db, me.id)
    await manager.broadcast_all(
        {"type": "new_comment", "post_id": post_id, "comment": serialized},
        exclude_user_ids=blockers,
    )

    if post.user_id != me.id:
        await _create_notification(
            db,
            recipient_id=post.user_id,
            actor=me,
            notif_type="comment",
            message=f"{me.nickname} commented on your post",
            link=f"home.html#post-{post.id}",
            ref_id=post.id,
        )

    return {"comment": serialized}


@app.put("/api/comments/{comment_id}")
@app.put("/api/posts/{post_id}/comments/{comment_id}")
async def update_comment(
    comment_id: int,
    payload: CommentRequest,
    post_id: Optional[int] = None,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    query = db.query(Comment).options(joinedload(Comment.author)).filter(Comment.id == comment_id)
    if post_id is not None:
        query = query.filter(Comment.post_id == post_id)
    comment = query.first()
    if not comment:
        raise HTTPException(status_code=404, detail="Comment not found.")
    if comment.user_id != me.id:
        raise HTTPException(status_code=403, detail="You can only edit your own comments.")

    content = payload.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Comment cannot be empty.")

    allowed, reason = check_content(content)
    if not allowed:
        raise HTTPException(status_code=400, detail=reason)

    comment.content = content
    comment.updated_at = utcnow()
    db.commit()
    db.refresh(comment)
    comment.author = me

    serialized = _serialize_comment(comment, db=db)
    blockers = _get_blockers_of(db, me.id)
    await manager.broadcast_all(
        {"type": "comment_updated", "post_id": comment.post_id, "comment": serialized},
        exclude_user_ids=blockers,
    )
    return {"comment": serialized}


@app.post("/api/posts/{post_id}/vote")
async def vote_poll(
    post_id: int,
    payload: VoteRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    post = db.query(Post).filter(Post.id == post_id).first()
    if not post:
        raise HTTPException(status_code=404, detail="Post not found.")

    poll = (
        db.query(Poll)
        .options(joinedload(Poll.options), joinedload(Poll.votes))
        .filter(Poll.post_id == post_id)
        .first()
    )
    if not poll:
        raise HTTPException(status_code=404, detail="Poll not found for this post.")

    valid_option_ids = {o.id for o in poll.options}
    if payload.option_id not in valid_option_ids:
        raise HTTPException(status_code=400, detail="Invalid poll option.")

    existing_vote = (
        db.query(PollVote)
        .filter(PollVote.poll_id == poll.id, PollVote.user_id == me.id)
        .first()
    )
    if existing_vote:
        existing_vote.option_id = payload.option_id
    else:
        db.add(PollVote(poll_id=poll.id, option_id=payload.option_id, user_id=me.id))
    db.commit()
    poll = (
        db.query(Poll)
        .options(joinedload(Poll.options), joinedload(Poll.votes))
        .filter(Poll.post_id == post_id)
        .first()
    )
    poll_for_me = _serialize_poll(poll, me.id)
    poll_public = _serialize_poll(poll, -1)
    await manager.broadcast_all(
        {
            "type": "poll_updated",
            "post_id": post_id,
            "poll": poll_public,
            "voter_id": me.id,
            "option_id": payload.option_id,
        }
    )
    return {"poll": poll_for_me}


# ---------------------------------------------------------------------------
# Users, Discovery, Profile, Friends & Blocking Routes
# ---------------------------------------------------------------------------
@app.get("/api/users/suggested")
def suggested_users(
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    blocked_ids = _get_blocked_ids(db, me.id)
    blockers = _get_blockers_of(db, me.id)
    excluded = blocked_ids | blockers | {me.id}

    users = (
        db.query(User)
        .filter(~User.id.in_(excluded))
        .order_by(desc(User.last_seen))
        .limit(20)
        .all()
    )
    rank_counts = _get_activity_counts(db, {u.id for u in users})
    result = []
    for u in users:
        data = _serialize_user_public(u, rank_counts=rank_counts)
        data["friendship_status"] = _friendship_status(db, me.id, u.id)
        result.append(data)
    return {"users": result}


@app.get("/api/search")
def global_search(
    q: str = Query(default="", max_length=100),
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    query_str = (q or "").strip()
    if not query_str:
        return {"query": "", "users": [], "groups": [], "posts": []}

    like_pattern = f"%{query_str}%"
    blocked_ids = _get_blocked_ids(db, me.id)
    blockers = _get_blockers_of(db, me.id)
    hidden_users = blocked_ids | blockers

    user_q = db.query(User).filter(
        or_(User.nickname.ilike(like_pattern), User.bio.ilike(like_pattern))
    )
    if hidden_users:
        user_q = user_q.filter(~User.id.in_(hidden_users))
    matched_users = user_q.order_by(desc(User.last_seen)).limit(8).all()

    matched_groups = (
        db.query(Group)
        .options(joinedload(Group.owner), joinedload(Group.members))
        .filter(or_(Group.name.ilike(like_pattern), Group.description.ilike(like_pattern)))
        .order_by(desc(Group.created_at))
        .limit(8)
        .all()
    )

    post_q = (
        db.query(Post)
        .outerjoin(Poll, Poll.post_id == Post.id)
        .options(
            joinedload(Post.author),
            joinedload(Post.likes),
            joinedload(Post.bookmarks),
            joinedload(Post.comments).joinedload(Comment.author),
            joinedload(Post.poll).joinedload(Poll.options),
            joinedload(Post.poll).joinedload(Poll.votes),
            joinedload(Post.shared_post).joinedload(Post.author),
        )
        .filter(or_(Post.content.ilike(like_pattern), Poll.question.ilike(like_pattern)))
    )
    if blocked_ids:
        post_q = post_q.filter(~Post.user_id.in_(blocked_ids))
    matched_posts = post_q.order_by(desc(Post.created_at)).limit(10).all()

    all_uids = {u.id for u in matched_users} | _collect_post_user_ids(matched_posts)
    rank_counts = _get_activity_counts(db, all_uids)

    users_out = []
    for u in matched_users:
        u_data = _serialize_user_public(u, rank_counts=rank_counts)
        u_data["friendship_status"] = (
            "self" if u.id == me.id else _friendship_status(db, me.id, u.id)
        )
        users_out.append(u_data)

    groups_out = [_serialize_group_summary(g, me.id) for g in matched_groups]
    posts_out = [
        _serialize_post(db, p, me.id, blocked_ids, rank_counts=rank_counts)
        for p in matched_posts
    ]
    return {
        "query": query_str,
        "users": users_out,
        "groups": groups_out,
        "posts": posts_out,
    }


@app.get("/api/users/{user_id}")
def get_user_profile(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")

    blocked_ids = _get_blocked_ids(db, me.id)
    blockers = _get_blockers_of(db, me.id)
    is_blocked_by_me = user_id in blocked_ids
    has_blocked_me = user_id in blockers

    posts_objs: List[Post] = []
    if not is_blocked_by_me and not has_blocked_me:
        post_query = (
            db.query(Post)
            .options(
                joinedload(Post.author),
                joinedload(Post.likes),
                joinedload(Post.bookmarks),
                joinedload(Post.comments).joinedload(Comment.author),
                joinedload(Post.poll).joinedload(Poll.options),
                joinedload(Post.poll).joinedload(Poll.votes),
                joinedload(Post.shared_post).joinedload(Post.author),
            )
            .filter(Post.user_id == target.id)
        )
        if target.id != me.id:
            post_query = post_query.filter(Post.is_anonymous.is_(False))
        posts_objs = post_query.order_by(desc(Post.created_at)).limit(25).all()

    rank_ids = {target.id} | _collect_post_user_ids(posts_objs)
    rank_counts = _get_activity_counts(db, rank_ids)

    profile = (
        _serialize_user_private(target, rank_counts=rank_counts)
        if target.id == me.id
        else _serialize_user_public(target, rank_counts=rank_counts)
    )
    profile["friendship_status"] = (
        "self" if target.id == me.id else _friendship_status(db, me.id, target.id)
    )
    profile["is_blocked_by_me"] = is_blocked_by_me
    profile["has_blocked_me"] = has_blocked_me

    posts = [
        _serialize_post(db, p, me.id, blocked_ids, rank_counts=rank_counts)
        for p in posts_objs
    ]
    return {"user": profile, "posts": posts}


@app.put("/api/profile")
async def update_profile(
    payload: UpdateProfileRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if payload.nickname is not None:
        nick = payload.nickname.strip()
        if len(nick) < 2 or len(nick) > 32:
            raise HTTPException(
                status_code=400, detail="Nickname must be between 2 and 32 characters."
            )
        allowed, reason = check_content(nick)
        if not allowed:
            raise HTTPException(status_code=400, detail=reason)
        nick_lower = nick.lower()
        conflict = (
            db.query(User)
            .filter(User.nickname_lower == nick_lower, User.id != me.id)
            .first()
        )
        if conflict:
            raise HTTPException(
                status_code=409,
                detail="This nickname is already taken. Please choose another.",
            )
        me.nickname = nick
        me.nickname_lower = nick_lower

    if payload.bio is not None:
        bio = payload.bio.strip()
        allowed, reason = check_content(bio)
        if not allowed:
            raise HTTPException(status_code=400, detail=reason)
        me.bio = bio[:500]

    if payload.avatar_url is not None:
        me.avatar_url = payload.avatar_url or None

    raw_answer = (payload.security_answer or "").strip()
    if raw_answer:
        q_input = payload.security_question or me.security_question
        q_key = _resolve_security_question_key(q_input)
        if not q_key or q_key not in SECURITY_QUESTIONS:
            raise HTTPException(
                status_code=400,
                detail="Please choose a valid security question.",
            )
        normalized_ans = _normalize_security_answer(raw_answer)
        if len(normalized_ans) < 2:
            raise HTTPException(
                status_code=400,
                detail="Your security answer must be at least 2 characters.",
            )
        me.security_question = q_key
        me.security_answer_hash = _hash_security_answer(normalized_ans)
    elif payload.security_question is not None:
        requested_q = _resolve_security_question_key(payload.security_question)
        if requested_q and requested_q != me.security_question:
            raise HTTPException(
                status_code=400,
                detail="Enter a security answer to set or change your security question.",
            )

    db.commit()
    db.refresh(me)

    await manager.broadcast_all(
        {"type": "user_updated", "user": _serialize_user_public(me, db=db)}
    )
    return {"user": _serialize_user_private(me, db=db)}


@app.delete("/api/account/nuke")
async def nuke_account(
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    uid = me.id
    post_ids = [r[0] for r in db.query(Post.id).filter(Post.user_id == uid).all()]
    owned_group_ids = [r[0] for r in db.query(Group.id).filter(Group.owner_id == uid).all()]
    my_group_msg_ids = [r[0] for r in db.query(GroupMessage.id).filter(GroupMessage.user_id == uid).all()]
    my_dm_ids = [
        r[0]
        for r in db.query(DirectMessage.id)
        .filter(or_(DirectMessage.sender_id == uid, DirectMessage.receiver_id == uid))
        .all()
    ]

    if owned_group_ids:
        db.query(Group).filter(Group.id.in_(owned_group_ids)).update(
            {"pinned_message_id": None}, synchronize_session=False
        )
    if my_group_msg_ids:
        db.query(Group).filter(Group.pinned_message_id.in_(my_group_msg_ids)).update(
            {"pinned_message_id": None}, synchronize_session=False
        )
        db.query(GroupMessage).filter(GroupMessage.reply_to_id.in_(my_group_msg_ids)).update(
            {"reply_to_id": None}, synchronize_session=False
        )
    if my_dm_ids:
        db.query(DirectMessage).filter(DirectMessage.reply_to_id.in_(my_dm_ids)).update(
            {"reply_to_id": None}, synchronize_session=False
        )
    if post_ids:
        db.query(Post).filter(Post.shared_post_id.in_(post_ids)).update(
            {"shared_post_id": None}, synchronize_session=False
        )

    db.query(Notification).filter(
        or_(Notification.user_id == uid, Notification.actor_id == uid)
    ).delete(synchronize_session=False)
    db.query(DirectMessage).filter(
        or_(DirectMessage.sender_id == uid, DirectMessage.receiver_id == uid)
    ).delete(synchronize_session=False)
    db.query(ConversationSetting).filter(
        or_(ConversationSetting.user_low_id == uid, ConversationSetting.user_high_id == uid)
    ).delete(synchronize_session=False)
    db.query(Friendship).filter(
        or_(Friendship.requester_id == uid, Friendship.addressee_id == uid)
    ).delete(synchronize_session=False)
    db.query(Block).filter(
        or_(Block.blocker_id == uid, Block.blocked_id == uid)
    ).delete(synchronize_session=False)

    db.query(PollVote).filter(PollVote.user_id == uid).delete(synchronize_session=False)
    db.query(PostLike).filter(PostLike.user_id == uid).delete(synchronize_session=False)
    db.query(PostBookmark).filter(PostBookmark.user_id == uid).delete(synchronize_session=False)
    db.query(Comment).filter(Comment.user_id == uid).delete(synchronize_session=False)

    if post_ids:
        poll_ids = [r[0] for r in db.query(Poll.id).filter(Poll.post_id.in_(post_ids)).all()]
        if poll_ids:
            db.query(PollVote).filter(PollVote.poll_id.in_(poll_ids)).delete(synchronize_session=False)
            db.query(PollOption).filter(PollOption.poll_id.in_(poll_ids)).delete(synchronize_session=False)
            db.query(Poll).filter(Poll.id.in_(poll_ids)).delete(synchronize_session=False)
        db.query(PostLike).filter(PostLike.post_id.in_(post_ids)).delete(synchronize_session=False)
        db.query(PostBookmark).filter(PostBookmark.post_id.in_(post_ids)).delete(synchronize_session=False)
        db.query(Comment).filter(Comment.post_id.in_(post_ids)).delete(synchronize_session=False)
        db.query(Post).filter(Post.id.in_(post_ids)).delete(synchronize_session=False)

    if owned_group_ids:
        owned_g_msg_ids = [
            r[0]
            for r in db.query(GroupMessage.id)
            .filter(GroupMessage.group_id.in_(owned_group_ids))
            .all()
        ]
        if owned_g_msg_ids:
            db.query(GroupMessage).filter(GroupMessage.reply_to_id.in_(owned_g_msg_ids)).update(
                {"reply_to_id": None}, synchronize_session=False
            )
        db.query(GroupMessage).filter(GroupMessage.group_id.in_(owned_group_ids)).delete(
            synchronize_session=False
        )
        db.query(GroupMember).filter(GroupMember.group_id.in_(owned_group_ids)).delete(
            synchronize_session=False
        )
        db.query(Group).filter(Group.id.in_(owned_group_ids)).delete(synchronize_session=False)

    db.query(GroupMessage).filter(GroupMessage.user_id == uid).delete(synchronize_session=False)
    db.query(GroupMember).filter(GroupMember.user_id == uid).delete(synchronize_session=False)
    db.query(User).filter(User.id == uid).delete(synchronize_session=False)
    db.commit()

    await manager.broadcast_all(
        {"type": "user_nuked", "user_id": uid},
        exclude_user_ids={uid},
    )
    for ws in list(manager.active_connections.get(uid, set())):
        try:
            await ws.close(code=4000)
        except Exception:
            pass
        await manager.disconnect(uid, ws)
    return {"ok": True}


@app.get("/api/friends")
def get_connections(
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    accepted_rows = (
        db.query(Friendship)
        .options(joinedload(Friendship.requester), joinedload(Friendship.addressee))
        .filter(
            Friendship.status == "accepted",
            or_(Friendship.requester_id == me.id, Friendship.addressee_id == me.id),
        )
        .all()
    )
    received_rows = (
        db.query(Friendship)
        .options(joinedload(Friendship.requester))
        .filter(Friendship.status == "pending", Friendship.addressee_id == me.id)
        .order_by(desc(Friendship.created_at))
        .all()
    )
    sent_rows = (
        db.query(Friendship)
        .options(joinedload(Friendship.addressee))
        .filter(Friendship.status == "pending", Friendship.requester_id == me.id)
        .order_by(desc(Friendship.created_at))
        .all()
    )
    block_rows = (
        db.query(Block)
        .options(joinedload(Block.blocked))
        .filter(Block.blocker_id == me.id)
        .order_by(desc(Block.created_at))
        .all()
    )

    friend_peers = [
        (row.addressee if row.requester_id == me.id else row.requester)
        for row in accepted_rows
    ]
    all_uids = (
        {p.id for p in friend_peers}
        | {r.requester.id for r in received_rows}
        | {r.addressee.id for r in sent_rows}
        | {b.blocked.id for b in block_rows}
    )
    rank_counts = _get_activity_counts(db, all_uids)

    friends = [_serialize_user_public(peer, rank_counts=rank_counts) for peer in friend_peers]
    received_requests = [_serialize_user_public(r.requester, rank_counts=rank_counts) for r in received_rows]
    sent_requests = [_serialize_user_public(r.addressee, rank_counts=rank_counts) for r in sent_rows]
    blocked_users = [_serialize_user_public(b.blocked, rank_counts=rank_counts) for b in block_rows]

    return {
        "friends": friends,
        "received_requests": received_requests,
        "sent_requests": sent_requests,
        "blocked_users": blocked_users,
    }


@app.post("/api/friends/request/{user_id}")
async def send_friend_request(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if user_id == me.id:
        raise HTTPException(status_code=400, detail="You cannot add yourself as a friend.")
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")
    if _is_blocked_either_way(db, me.id, user_id):
        raise HTTPException(
            status_code=403,
            detail="Cannot send friend request due to block settings.",
        )

    existing = (
        db.query(Friendship)
        .filter(
            or_(
                and_(Friendship.requester_id == me.id, Friendship.addressee_id == user_id),
                and_(Friendship.requester_id == user_id, Friendship.addressee_id == me.id),
            )
        )
        .first()
    )
    if existing:
        if existing.status == "accepted":
            return {"status": "friends"}
        if existing.requester_id == user_id:
            existing.status = "accepted"
            db.commit()
            await _create_notification(
                db,
                recipient_id=user_id,
                actor=me,
                notif_type="friend_accepted",
                message=f"{me.nickname} accepted your friend request",
                link="profile.html",
                ref_id=me.id,
            )
            await manager.send_to_users(
                [me.id, user_id], {"type": "friend_update"}
            )
            return {"status": "friends"}
        return {"status": "pending_sent"}

    db.add(Friendship(requester_id=me.id, addressee_id=user_id, status="pending"))
    db.commit()

    await _create_notification(
        db,
        recipient_id=user_id,
        actor=me,
        notif_type="friend_request",
        message=f"{me.nickname} sent you a friend request",
        link="profile.html",
        ref_id=me.id,
    )
    await manager.send_to_users([me.id, user_id], {"type": "friend_update"})
    return {"status": "pending_sent"}


@app.post("/api/friends/accept/{user_id}")
async def accept_friend_request(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    row = (
        db.query(Friendship)
        .filter(
            Friendship.requester_id == user_id,
            Friendship.addressee_id == me.id,
            Friendship.status == "pending",
        )
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail="Pending friend request not found.")
    row.status = "accepted"
    db.commit()

    await _create_notification(
        db,
        recipient_id=user_id,
        actor=me,
        notif_type="friend_accepted",
        message=f"{me.nickname} accepted your friend request",
        link="profile.html",
        ref_id=me.id,
    )
    await manager.send_to_users([me.id, user_id], {"type": "friend_update"})
    return {"status": "friends"}


@app.post("/api/friends/decline/{user_id}")
async def decline_friend_request(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    row = (
        db.query(Friendship)
        .filter(
            Friendship.requester_id == user_id,
            Friendship.addressee_id == me.id,
            Friendship.status == "pending",
        )
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail="Pending friend request not found.")
    db.delete(row)
    db.commit()
    await manager.send_to_users([me.id, user_id], {"type": "friend_update"})
    return {"status": "none"}


@app.delete("/api/friends/cancel/{user_id}")
async def cancel_friend_request(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    row = (
        db.query(Friendship)
        .filter(
            Friendship.requester_id == me.id,
            Friendship.addressee_id == user_id,
            Friendship.status == "pending",
        )
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail="Sent friend request not found.")
    db.delete(row)
    db.commit()
    await manager.send_to_users([me.id, user_id], {"type": "friend_update"})
    return {"status": "none"}


@app.delete("/api/friends/{user_id}")
async def unfriend_user(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    row = (
        db.query(Friendship)
        .filter(
            Friendship.status == "accepted",
            or_(
                and_(Friendship.requester_id == me.id, Friendship.addressee_id == user_id),
                and_(Friendship.requester_id == user_id, Friendship.addressee_id == me.id),
            ),
        )
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail="Friendship not found.")
    db.delete(row)
    db.commit()
    await manager.send_to_users([me.id, user_id], {"type": "friend_update"})
    return {"status": "none"}


@app.post("/api/users/{user_id}/block")
async def block_user(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if user_id == me.id:
        raise HTTPException(status_code=400, detail="You cannot block yourself.")
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")

    existing = (
        db.query(Block)
        .filter(Block.blocker_id == me.id, Block.blocked_id == user_id)
        .first()
    )
    if not existing:
        db.add(Block(blocker_id=me.id, blocked_id=user_id))

    # Sever any friendship or pending request between them
    db.query(Friendship).filter(
        or_(
            and_(Friendship.requester_id == me.id, Friendship.addressee_id == user_id),
            and_(Friendship.requester_id == user_id, Friendship.addressee_id == me.id),
        )
    ).delete(synchronize_session=False)
    db.commit()

    await manager.send_to_user(
        me.id,
        {"type": "block_updated", "blocked_user_id": user_id, "blocked": True},
    )
    await manager.send_to_user(user_id, {"type": "friend_update"})
    return {"blocked": True}


@app.delete("/api/users/{user_id}/block")
async def unblock_user(
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    row = (
        db.query(Block)
        .filter(Block.blocker_id == me.id, Block.blocked_id == user_id)
        .first()
    )
    if row:
        db.delete(row)
        db.commit()
    await manager.send_to_user(
        me.id,
        {"type": "block_updated", "blocked_user_id": user_id, "blocked": False},
    )
    return {"blocked": False}


# ---------------------------------------------------------------------------
# Messenger / Secret Chats Routes
# ---------------------------------------------------------------------------
@app.get("/api/messages/conversations")
def list_conversations(
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _purge_expired_dms(db)
    blocked_ids = _get_blocked_ids(db, me.id)

    msgs = (
        db.query(DirectMessage)
        .filter(
            or_(DirectMessage.sender_id == me.id, DirectMessage.receiver_id == me.id)
        )
        .order_by(desc(DirectMessage.created_at), desc(DirectMessage.id))
        .all()
    )

    conv_map: Dict[int, Dict[str, Any]] = {}
    for m in msgs:
        peer_id = m.receiver_id if m.sender_id == me.id else m.sender_id
        if peer_id in blocked_ids:
            continue
        if peer_id not in conv_map:
            conv_map[peer_id] = {
                "last_message": _serialize_dm(m),
                "unread_count": 0,
            }
        if m.receiver_id == me.id and not m.is_read:
            conv_map[peer_id]["unread_count"] += 1

    if not conv_map:
        return {"conversations": []}

    peers = db.query(User).filter(User.id.in_(list(conv_map.keys()))).all()
    peer_lookup = {u.id: u for u in peers}
    rank_counts = _get_activity_counts(db, set(peer_lookup.keys()))

    conversations = []
    for peer_id, entry in conv_map.items():
        peer = peer_lookup.get(peer_id)
        if not peer:
            continue
        conversations.append(
            {
                "peer": _serialize_user_public(peer, rank_counts=rank_counts),
                "last_message": entry["last_message"],
                "unread_count": entry["unread_count"],
                "disappearing_enabled": _get_conv_disappearing(db, me.id, peer_id),
            }
        )
    return {"conversations": conversations}


@app.get("/api/messages/{peer_id}")
def get_conversation_messages(
    peer_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _purge_expired_dms(db)
    peer = db.query(User).filter(User.id == peer_id).first()
    if not peer:
        raise HTTPException(status_code=404, detail="User not found.")

    blocked_ids = _get_blocked_ids(db, me.id)
    blockers = _get_blockers_of(db, me.id)

    # Mark incoming messages as read
    db.query(DirectMessage).filter(
        DirectMessage.sender_id == peer_id,
        DirectMessage.receiver_id == me.id,
        DirectMessage.is_read.is_(False),
    ).update({"is_read": True}, synchronize_session=False)
    db.commit()

    messages = (
        db.query(DirectMessage)
        .filter(
            or_(
                and_(DirectMessage.sender_id == me.id, DirectMessage.receiver_id == peer_id),
                and_(DirectMessage.sender_id == peer_id, DirectMessage.receiver_id == me.id),
            )
        )
        .order_by(DirectMessage.created_at, DirectMessage.id)
        .all()
    )

    return {
        "peer": _serialize_user_public(peer, db=db),
        "disappearing_enabled": _get_conv_disappearing(db, me.id, peer_id),
        "is_blocked": peer_id in blocked_ids,
        "blocked_by_peer": peer_id in blockers,
        "messages": [_serialize_dm(m) for m in messages],
    }


async def _create_and_send_dm(
    db: Session,
    sender: User,
    peer_id: int,
    content: str,
    image_url: Optional[str],
    is_disappearing: Optional[bool],
    audio_url: Optional[str] = None,
    reply_to_id: Optional[int] = None,
) -> Dict[str, Any]:
    if peer_id == sender.id:
        raise HTTPException(status_code=400, detail="Cannot message yourself.")
    peer = db.query(User).filter(User.id == peer_id).first()
    if not peer:
        raise HTTPException(status_code=404, detail="Recipient not found.")
    if _is_blocked_either_way(db, sender.id, peer_id):
        raise HTTPException(
            status_code=403,
            detail="Messaging is blocked between you and this user.",
        )

    cleaned_content = (content or "").strip()
    if not cleaned_content and not image_url and not audio_url:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    allowed, reason = check_content(cleaned_content)
    if not allowed:
        raise HTTPException(status_code=400, detail=reason)

    resolved_reply_id: Optional[int] = None
    reply_snapshot: Optional[str] = None
    if reply_to_id is not None:
        target_msg = (
            db.query(DirectMessage)
            .filter(
                DirectMessage.id == reply_to_id,
                or_(
                    and_(DirectMessage.sender_id == sender.id, DirectMessage.receiver_id == peer_id),
                    and_(DirectMessage.sender_id == peer_id, DirectMessage.receiver_id == sender.id),
                ),
            )
            .first()
        )
        if target_msg:
            resolved_reply_id = target_msg.id
            target_sender_name = sender.nickname if target_msg.sender_id == sender.id else peer.nickname
            reply_snapshot = json.dumps(
                {
                    "id": target_msg.id,
                    "sender_id": target_msg.sender_id,
                    "nickname": target_sender_name,
                    "content": (target_msg.content or "")[:140],
                    "has_image": bool(target_msg.image_url),
                    "has_audio": bool(target_msg.audio_url),
                }
            )

    disappearing = (
        is_disappearing
        if is_disappearing is not None
        else _get_conv_disappearing(db, sender.id, peer_id)
    )
    expires_at = utcnow() + timedelta(seconds=30) if disappearing else None

    msg = DirectMessage(
        sender_id=sender.id,
        receiver_id=peer_id,
        content=cleaned_content,
        image_url=image_url,
        audio_url=audio_url,
        reply_to_id=resolved_reply_id,
        reply_to_snapshot=reply_snapshot,
        is_disappearing=disappearing,
        expires_at=expires_at,
        is_read=False,
    )
    db.add(msg)
    db.commit()
    db.refresh(msg)

    serialized = _serialize_dm(msg)
    payload = {
        "type": "new_dm",
        "message": serialized,
        "sender": _serialize_user_public(sender, db=db),
        "receiver": _serialize_user_public(peer, db=db),
    }
    await manager.send_to_users([sender.id, peer_id], payload)
    return serialized


@app.post("/api/messages/{peer_id}")
async def send_dm(
    peer_id: int,
    payload: DirectMessageRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    serialized = await _create_and_send_dm(
        db,
        sender=me,
        peer_id=peer_id,
        content=payload.content,
        image_url=payload.image_url,
        is_disappearing=payload.is_disappearing,
        audio_url=payload.audio_url,
        reply_to_id=payload.reply_to_id,
    )
    return {"message": serialized}


@app.put("/api/messages/{peer_id}/disappearing")
async def toggle_disappearing(
    peer_id: int,
    payload: DisappearingToggleRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    peer = db.query(User).filter(User.id == peer_id).first()
    if not peer:
        raise HTTPException(status_code=404, detail="User not found.")
    low, high = min(me.id, peer_id), max(me.id, peer_id)
    setting = (
        db.query(ConversationSetting)
        .filter(
            ConversationSetting.user_low_id == low,
            ConversationSetting.user_high_id == high,
        )
        .first()
    )
    if setting:
        setting.disappearing_enabled = payload.enabled
    else:
        db.add(
            ConversationSetting(
                user_low_id=low,
                user_high_id=high,
                disappearing_enabled=payload.enabled,
            )
        )
    db.commit()

    await manager.send_to_users(
        [me.id, peer_id],
        {
            "type": "disappearing_toggled",
            "peer_a": me.id,
            "peer_b": peer_id,
            "enabled": payload.enabled,
            "toggled_by": me.id,
        },
    )
    return {"enabled": payload.enabled}


@app.delete("/api/messages/{peer_id}")
async def clear_chat(
    peer_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    db.query(DirectMessage).filter(
        or_(
            and_(DirectMessage.sender_id == me.id, DirectMessage.receiver_id == peer_id),
            and_(DirectMessage.sender_id == peer_id, DirectMessage.receiver_id == me.id),
        )
    ).delete(synchronize_session=False)
    db.commit()

    await manager.send_to_users(
        [me.id, peer_id],
        {
            "type": "chat_cleared",
            "peer_a": me.id,
            "peer_b": peer_id,
            "cleared_by": me.id,
        },
    )
    return {"ok": True}


# ---------------------------------------------------------------------------
# Groups Routes
# ---------------------------------------------------------------------------
def _serialize_group_summary(
    group: Group, viewer_id: int
) -> Dict[str, Any]:
    approved_count = 0
    pending_count = 0
    my_role: Optional[str] = None
    my_status: Optional[str] = None

    for m in group.members:
        if m.status == "approved":
            approved_count += 1
        elif m.status == "pending":
            pending_count += 1
        if m.user_id == viewer_id:
            my_role = m.role
            my_status = m.status

    is_privileged = my_status == "approved" and my_role in ("owner", "admin")
    return {
        "id": group.id,
        "name": group.name,
        "description": group.description or "",
        "cover_image_url": group.cover_image_url,
        "group_type": group.group_type,
        "owner_id": group.owner_id,
        "owner_nickname": group.owner.nickname if group.owner else "",
        "pinned_message_id": group.pinned_message_id,
        "member_count": approved_count,
        "my_role": my_role,
        "my_status": my_status,
        "pending_requests_count": pending_count if is_privileged else 0,
        "created_at": iso_utc(group.created_at),
    }


def _serialize_group_message(
    msg: GroupMessage,
    rank_counts: Optional[Dict[int, int]] = None,
    db: Optional[Session] = None,
) -> Dict[str, Any]:
    return {
        "id": msg.id,
        "group_id": msg.group_id,
        "content": msg.content,
        "image_url": msg.image_url,
        "audio_url": msg.audio_url,
        "reply_to_id": msg.reply_to_id,
        "reply_to": _parse_reply_snapshot(msg.reply_to_snapshot),
        "created_at": iso_utc(msg.created_at),
        "author": _serialize_user_public(msg.author, rank_counts=rank_counts, db=db),
    }


@app.get("/api/groups")
def list_groups(
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    groups = (
        db.query(Group)
        .options(joinedload(Group.owner), joinedload(Group.members))
        .order_by(desc(Group.created_at))
        .all()
    )
    items = [_serialize_group_summary(g, me.id) for g in groups]
    items.sort(key=lambda x: (x["member_count"], x["created_at"]), reverse=True)
    return {"groups": items}


@app.post("/api/groups")
async def create_group(
    payload: CreateGroupRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    desc_text = (payload.description or "").strip()
    group_type = payload.group_type.lower().strip()
    if group_type not in ("public", "private"):
        raise HTTPException(status_code=400, detail="Group type must be 'public' or 'private'.")
    if len(name) < 2 or len(name) > 80:
        raise HTTPException(status_code=400, detail="Group name must be 2-80 characters.")

    for text_part in [name, desc_text]:
        allowed, reason = check_content(text_part)
        if not allowed:
            raise HTTPException(status_code=400, detail=reason)

    group = Group(
        name=name,
        description=desc_text,
        cover_image_url=payload.cover_image_url,
        group_type=group_type,
        owner_id=me.id,
    )
    db.add(group)
    db.flush()
    db.add(
        GroupMember(
            group_id=group.id,
            user_id=me.id,
            role="owner",
            status="approved",
        )
    )
    db.commit()

    full_group = (
        db.query(Group)
        .options(joinedload(Group.owner), joinedload(Group.members))
        .filter(Group.id == group.id)
        .first()
    )
    summary = _serialize_group_summary(full_group, me.id)
    await manager.broadcast_all({"type": "group_updated", "group_id": group.id})
    return {"group": summary}


@app.get("/api/groups/{group_id}")
def get_group_detail(
    group_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    group = (
        db.query(Group)
        .options(
            joinedload(Group.owner),
            joinedload(Group.members).joinedload(GroupMember.user),
        )
        .filter(Group.id == group_id)
        .first()
    )
    if not group:
        raise HTTPException(status_code=404, detail="Group not found.")

    summary = _serialize_group_summary(group, me.id)
    is_member = summary["my_status"] == "approved"
    is_privileged = is_member and summary["my_role"] in ("owner", "admin")

    # Enforce strict privacy: non-members cannot access private group content
    if not is_member:
        return {
            "group": summary,
            "can_access": False,
            "members": [],
            "pending_requests": [],
            "messages": [],
            "pinned_message": None,
        }

    blocked_ids = _get_blocked_ids(db, me.id)
    msgs = (
        db.query(GroupMessage)
        .options(joinedload(GroupMessage.author))
        .filter(GroupMessage.group_id == group_id)
        .order_by(GroupMessage.created_at, GroupMessage.id)
        .limit(200)
        .all()
    )
    pinned_obj: Optional[GroupMessage] = None
    if group.pinned_message_id:
        pinned_obj = (
            db.query(GroupMessage)
            .options(joinedload(GroupMessage.author))
            .filter(
                GroupMessage.id == group.pinned_message_id,
                GroupMessage.group_id == group_id,
            )
            .first()
        )

    rank_uids = {m.user_id for m in group.members} | {msg.user_id for msg in msgs}
    if pinned_obj:
        rank_uids.add(pinned_obj.user_id)
    rank_counts = _get_activity_counts(db, rank_uids)

    role_order = {"owner": 0, "admin": 1, "member": 2}
    members = []
    pending_requests = []
    for m in group.members:
        user_data = _serialize_user_public(m.user, rank_counts=rank_counts)
        item = {
            "user_id": m.user_id,
            "role": m.role,
            "status": m.status,
            "joined_at": iso_utc(m.created_at),
            "user": user_data,
        }
        if m.status == "approved":
            members.append(item)
        elif m.status == "pending" and is_privileged:
            pending_requests.append(item)

    members.sort(key=lambda m: (role_order.get(m["role"], 9), m["user"]["nickname"].lower()))

    visible_messages = [
        _serialize_group_message(msg, rank_counts=rank_counts)
        for msg in msgs
        if msg.user_id not in blocked_ids
    ]
    pinned_serialized = (
        _serialize_group_message(pinned_obj, rank_counts=rank_counts)
        if pinned_obj and pinned_obj.user_id not in blocked_ids
        else None
    )

    return {
        "group": summary,
        "can_access": True,
        "members": members,
        "pending_requests": pending_requests,
        "messages": visible_messages,
        "pinned_message": pinned_serialized,
    }


@app.post("/api/groups/{group_id}/join")
async def join_or_request_group(
    group_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    group = (
        db.query(Group)
        .options(joinedload(Group.members))
        .filter(Group.id == group_id)
        .first()
    )
    if not group:
        raise HTTPException(status_code=404, detail="Group not found.")

    existing = (
        db.query(GroupMember)
        .filter(GroupMember.group_id == group_id, GroupMember.user_id == me.id)
        .first()
    )
    if existing:
        return {"status": existing.status, "role": existing.role}

    if group.group_type == "public":
        member = GroupMember(
            group_id=group_id, user_id=me.id, role="member", status="approved"
        )
        db.add(member)
        db.commit()
        await manager.broadcast_all({"type": "group_updated", "group_id": group_id})
        return {"status": "approved", "role": "member"}

    member = GroupMember(
        group_id=group_id, user_id=me.id, role="member", status="pending"
    )
    db.add(member)
    db.commit()

    # Notify group owner and admins of the join request
    admins = [
        m.user_id
        for m in group.members
        if m.status == "approved" and m.role in ("owner", "admin")
    ]
    for admin_id in admins:
        await _create_notification(
            db,
            recipient_id=admin_id,
            actor=me,
            notif_type="group_request",
            message=f"{me.nickname} requested to join '{group.name}'",
            link=f"groups.html?group={group.id}",
            ref_id=group.id,
        )
    await manager.send_to_users(
        admins + [me.id], {"type": "group_updated", "group_id": group_id}
    )
    return {"status": "pending", "role": "member"}


@app.post("/api/groups/{group_id}/leave")
async def leave_group(
    group_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    member = (
        db.query(GroupMember)
        .filter(GroupMember.group_id == group_id, GroupMember.user_id == me.id)
        .first()
    )
    if not member:
        raise HTTPException(status_code=404, detail="Membership not found.")
    if member.role == "owner":
        raise HTTPException(
            status_code=400, detail="Group owner cannot leave without deleting the group."
        )
    db.delete(member)
    db.commit()
    await manager.broadcast_all({"type": "group_updated", "group_id": group_id})
    return {"ok": True}


async def _create_and_send_group_message(
    db: Session,
    sender: User,
    group_id: int,
    content: str,
    image_url: Optional[str],
    audio_url: Optional[str] = None,
    reply_to_id: Optional[int] = None,
) -> Dict[str, Any]:
    group = (
        db.query(Group)
        .options(joinedload(Group.members))
        .filter(Group.id == group_id)
        .first()
    )
    if not group:
        raise HTTPException(status_code=404, detail="Group not found.")

    my_membership = next(
        (m for m in group.members if m.user_id == sender.id and m.status == "approved"),
        None,
    )
    if not my_membership:
        raise HTTPException(
            status_code=403,
            detail="Only approved group members can send messages in this group.",
        )

    cleaned = (content or "").strip()
    if not cleaned and not image_url and not audio_url:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    allowed, reason = check_content(cleaned)
    if not allowed:
        raise HTTPException(status_code=400, detail=reason)

    resolved_reply_id: Optional[int] = None
    reply_snapshot: Optional[str] = None
    if reply_to_id is not None:
        target_msg = (
            db.query(GroupMessage)
            .options(joinedload(GroupMessage.author))
            .filter(GroupMessage.id == reply_to_id, GroupMessage.group_id == group_id)
            .first()
        )
        if target_msg:
            resolved_reply_id = target_msg.id
            reply_snapshot = json.dumps(
                {
                    "id": target_msg.id,
                    "author_id": target_msg.user_id,
                    "nickname": target_msg.author.nickname if target_msg.author else "Member",
                    "content": (target_msg.content or "")[:140],
                    "has_image": bool(target_msg.image_url),
                    "has_audio": bool(target_msg.audio_url),
                }
            )

    msg = GroupMessage(
        group_id=group_id,
        user_id=sender.id,
        content=cleaned,
        image_url=image_url,
        audio_url=audio_url,
        reply_to_id=resolved_reply_id,
        reply_to_snapshot=reply_snapshot,
    )
    db.add(msg)
    db.commit()
    db.refresh(msg)
    msg.author = sender

    serialized = _serialize_group_message(msg, db=db)
    blockers = _get_blockers_of(db, sender.id)
    recipient_ids = [
        m.user_id
        for m in group.members
        if m.status == "approved" and m.user_id not in blockers
    ]
    await manager.send_to_users(
        recipient_ids,
        {
            "type": "new_group_message",
            "group_id": group_id,
            "message": serialized,
        },
    )
    return serialized


@app.post("/api/groups/{group_id}/messages")
async def post_group_message(
    group_id: int,
    payload: GroupMessageRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    serialized = await _create_and_send_group_message(
        db,
        sender=me,
        group_id=group_id,
        content=payload.content,
        image_url=payload.image_url,
        audio_url=payload.audio_url,
        reply_to_id=payload.reply_to_id,
    )
    return {"message": serialized}


@app.post("/api/groups/{group_id}/pin/{message_id}")
async def pin_group_message(
    group_id: int,
    message_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _require_group_moderator(db, group_id, me.id)
    group = (
        db.query(Group)
        .options(joinedload(Group.members))
        .filter(Group.id == group_id)
        .first()
    )
    if not group:
        raise HTTPException(status_code=404, detail="Group not found.")

    msg = (
        db.query(GroupMessage)
        .options(joinedload(GroupMessage.author))
        .filter(GroupMessage.id == message_id, GroupMessage.group_id == group_id)
        .first()
    )
    if not msg:
        raise HTTPException(status_code=404, detail="Message not found in this group.")

    group.pinned_message_id = msg.id
    db.commit()

    serialized = _serialize_group_message(msg, db=db)
    recipient_ids = [m.user_id for m in group.members if m.status == "approved"]
    await manager.send_to_users(
        recipient_ids,
        {
            "type": "group_pin_updated",
            "group_id": group_id,
            "pinned_message": serialized,
        },
    )
    return {"pinned_message": serialized}


@app.delete("/api/groups/{group_id}/pin")
async def unpin_group_message(
    group_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _require_group_moderator(db, group_id, me.id)
    group = (
        db.query(Group)
        .options(joinedload(Group.members))
        .filter(Group.id == group_id)
        .first()
    )
    if not group:
        raise HTTPException(status_code=404, detail="Group not found.")

    group.pinned_message_id = None
    db.commit()

    recipient_ids = [m.user_id for m in group.members if m.status == "approved"]
    await manager.send_to_users(
        recipient_ids,
        {
            "type": "group_pin_updated",
            "group_id": group_id,
            "pinned_message": None,
        },
    )
    return {"pinned_message": None}


def _require_group_moderator(db: Session, group_id: int, user_id: int) -> GroupMember:
    membership = (
        db.query(GroupMember)
        .filter(
            GroupMember.group_id == group_id,
            GroupMember.user_id == user_id,
            GroupMember.status == "approved",
        )
        .first()
    )
    if not membership or membership.role not in ("owner", "admin"):
        raise HTTPException(
            status_code=403,
            detail="Only group owners and admins can perform this action.",
        )
    return membership


@app.post("/api/groups/{group_id}/requests/{user_id}/approve")
async def approve_group_request(
    group_id: int,
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _require_group_moderator(db, group_id, me.id)
    group = db.query(Group).filter(Group.id == group_id).first()
    target_member = (
        db.query(GroupMember)
        .filter(
            GroupMember.group_id == group_id,
            GroupMember.user_id == user_id,
            GroupMember.status == "pending",
        )
        .first()
    )
    if not target_member:
        raise HTTPException(status_code=404, detail="Pending join request not found.")
    target_member.status = "approved"
    db.commit()

    await _create_notification(
        db,
        recipient_id=user_id,
        actor=me,
        notif_type="group_approved",
        message=f"Your request to join '{group.name}' was approved!",
        link=f"groups.html?group={group_id}",
        ref_id=group_id,
    )
    await manager.broadcast_all({"type": "group_updated", "group_id": group_id})
    return {"ok": True}


@app.post("/api/groups/{group_id}/requests/{user_id}/decline")
async def decline_group_request(
    group_id: int,
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _require_group_moderator(db, group_id, me.id)
    target_member = (
        db.query(GroupMember)
        .filter(
            GroupMember.group_id == group_id,
            GroupMember.user_id == user_id,
            GroupMember.status == "pending",
        )
        .first()
    )
    if not target_member:
        raise HTTPException(status_code=404, detail="Pending join request not found.")
    db.delete(target_member)
    db.commit()
    await manager.send_to_users(
        [me.id, user_id], {"type": "group_updated", "group_id": group_id}
    )
    return {"ok": True}


@app.post("/api/groups/{group_id}/members/{user_id}/promote")
async def promote_group_member(
    group_id: int,
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    _require_group_moderator(db, group_id, me.id)
    group = db.query(Group).filter(Group.id == group_id).first()
    target = (
        db.query(GroupMember)
        .filter(
            GroupMember.group_id == group_id,
            GroupMember.user_id == user_id,
            GroupMember.status == "approved",
        )
        .first()
    )
    if not target:
        raise HTTPException(status_code=404, detail="Group member not found.")
    if target.role == "owner":
        raise HTTPException(status_code=400, detail="User is already the owner.")
    target.role = "admin"
    db.commit()

    await _create_notification(
        db,
        recipient_id=user_id,
        actor=me,
        notif_type="group_promoted",
        message=f"You were promoted to Admin in '{group.name}'",
        link=f"groups.html?group={group_id}",
        ref_id=group_id,
    )
    await manager.broadcast_all({"type": "group_updated", "group_id": group_id})
    return {"ok": True}


@app.post("/api/groups/{group_id}/members/{user_id}/demote")
async def demote_group_admin(
    group_id: int,
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    actor_membership = _require_group_moderator(db, group_id, me.id)
    if actor_membership.role != "owner":
        raise HTTPException(status_code=403, detail="Only the group owner can demote admins.")
    target = (
        db.query(GroupMember)
        .filter(
            GroupMember.group_id == group_id,
            GroupMember.user_id == user_id,
            GroupMember.status == "approved",
        )
        .first()
    )
    if not target or target.role == "owner":
        raise HTTPException(status_code=404, detail="Admin member not found.")
    target.role = "member"
    db.commit()
    await manager.broadcast_all({"type": "group_updated", "group_id": group_id})
    return {"ok": True}


@app.delete("/api/groups/{group_id}/members/{user_id}")
async def remove_group_member(
    group_id: int,
    user_id: int,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    actor_membership = _require_group_moderator(db, group_id, me.id)
    target = (
        db.query(GroupMember)
        .filter(GroupMember.group_id == group_id, GroupMember.user_id == user_id)
        .first()
    )
    if not target:
        raise HTTPException(status_code=404, detail="Member not found.")
    if target.role == "owner":
        raise HTTPException(status_code=400, detail="Cannot remove the group owner.")
    if actor_membership.role == "admin" and target.role == "admin":
        raise HTTPException(status_code=403, detail="Admins cannot remove other admins.")

    db.delete(target)
    db.commit()
    await manager.broadcast_all(
        {"type": "group_updated", "group_id": group_id, "removed_user_id": user_id}
    )
    return {"ok": True}


# ---------------------------------------------------------------------------
# Notifications Routes
# ---------------------------------------------------------------------------
@app.get("/api/notifications")
def list_notifications(
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(Notification)
        .options(joinedload(Notification.actor))
        .filter(Notification.user_id == me.id)
        .order_by(desc(Notification.created_at))
        .limit(40)
        .all()
    )
    unread_count = (
        db.query(func.count(Notification.id))
        .filter(Notification.user_id == me.id, Notification.is_read.is_(False))
        .scalar()
        or 0
    )
    return {
        "unread_count": unread_count,
        "notifications": [
            {
                "id": n.id,
                "notif_type": n.notif_type,
                "message": n.message,
                "link": n.link,
                "ref_id": n.ref_id,
                "is_read": n.is_read,
                "created_at": iso_utc(n.created_at),
                "actor": _serialize_user_public(n.actor) if n.actor else None,
            }
            for n in rows
        ],
    }


@app.post("/api/notifications/read")
def mark_notifications_read(
    payload: ReadNotificationsRequest,
    me: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    q = db.query(Notification).filter(Notification.user_id == me.id)
    if payload.notification_id is not None:
        q = q.filter(Notification.id == payload.notification_id)
    q.update({"is_read": True}, synchronize_session=False)
    db.commit()
    return {"ok": True, "unread_count": 0}


# ---------------------------------------------------------------------------
# Real-Time WebSocket Endpoint
# ---------------------------------------------------------------------------
@app.websocket("/ws")
async def websocket_endpoint(
    websocket: WebSocket,
    token: str = Query(default=""),
):
    db = SessionLocal()
    user: Optional[User] = None
    try:
        user = db.query(User).filter(User.session_token == token).first()
        if not user:
            await websocket.close(code=4401)
            return
        user_id = user.id
        user.last_seen = utcnow()
        db.commit()
    finally:
        db.close()

    await manager.connect(user_id, websocket)
    await websocket.send_json(
        {
            "type": "connected",
            "user_id": user_id,
            "online_user_ids": manager.online_user_ids(),
        }
    )

    try:
        while True:
            data = await websocket.receive_json()
            msg_type = data.get("type")

            if msg_type == "ping":
                await websocket.send_json({"type": "pong"})

            elif msg_type == "typing":
                peer_id = data.get("peer_id")
                is_typing = bool(data.get("is_typing", False))
                if isinstance(peer_id, int):
                    db = SessionLocal()
                    try:
                        if not _is_blocked_either_way(db, user_id, peer_id):
                            await manager.send_to_user(
                                peer_id,
                                {
                                    "type": "typing",
                                    "user_id": user_id,
                                    "peer_id": peer_id,
                                    "is_typing": is_typing,
                                },
                            )
                    finally:
                        db.close()

            elif msg_type == "group_typing":
                group_id = data.get("group_id")
                is_typing = bool(data.get("is_typing", False))
                if isinstance(group_id, int):
                    db = SessionLocal()
                    try:
                        member_ids = [
                            r[0]
                            for r in db.query(GroupMember.user_id)
                            .filter(
                                GroupMember.group_id == group_id,
                                GroupMember.status == "approved",
                            )
                            .all()
                        ]
                        if user_id in member_ids:
                            nickname = (
                                db.query(User.nickname)
                                .filter(User.id == user_id)
                                .scalar()
                                or ""
                            )
                            others = [uid for uid in member_ids if uid != user_id]
                            await manager.send_to_users(
                                others,
                                {
                                    "type": "group_typing",
                                    "group_id": group_id,
                                    "user_id": user_id,
                                    "nickname": nickname,
                                    "is_typing": is_typing,
                                },
                            )
                    finally:
                        db.close()

            elif msg_type == "send_dm":
                peer_id = data.get("peer_id")
                content = str(data.get("content") or "")
                image_url = data.get("image_url")
                audio_url = data.get("audio_url")
                reply_to_id = data.get("reply_to_id")
                is_disappearing = data.get("is_disappearing")
                if isinstance(peer_id, int):
                    db = SessionLocal()
                    try:
                        sender = db.query(User).filter(User.id == user_id).first()
                        if sender:
                            await _create_and_send_dm(
                                db,
                                sender=sender,
                                peer_id=peer_id,
                                content=content,
                                image_url=image_url,
                                is_disappearing=is_disappearing,
                                audio_url=audio_url,
                                reply_to_id=reply_to_id if isinstance(reply_to_id, int) else None,
                            )
                    except HTTPException as exc:
                        await websocket.send_json(
                            {
                                "type": "error",
                                "code": "DM_REJECTED",
                                "message": exc.detail,
                            }
                        )
                    finally:
                        db.close()

            elif msg_type == "send_group_message":
                group_id = data.get("group_id")
                content = str(data.get("content") or "")
                image_url = data.get("image_url")
                audio_url = data.get("audio_url")
                reply_to_id = data.get("reply_to_id")
                if isinstance(group_id, int):
                    db = SessionLocal()
                    try:
                        sender = db.query(User).filter(User.id == user_id).first()
                        if sender:
                            await _create_and_send_group_message(
                                db,
                                sender=sender,
                                group_id=group_id,
                                content=content,
                                image_url=image_url,
                                audio_url=audio_url,
                                reply_to_id=reply_to_id if isinstance(reply_to_id, int) else None,
                            )
                    except HTTPException as exc:
                        await websocket.send_json(
                            {
                                "type": "error",
                                "code": "GROUP_MSG_REJECTED",
                                "message": exc.detail,
                            }
                        )
                    finally:
                        db.close()

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        db = SessionLocal()
        try:
            u = db.query(User).filter(User.id == user_id).first()
            if u:
                u.last_seen = utcnow()
                db.commit()
        finally:
            db.close()
        await manager.disconnect(user_id, websocket)


# ---------------------------------------------------------------------------
# Static Frontend & Uploads Serving
# ---------------------------------------------------------------------------
app.mount("/uploads", StaticFiles(directory=str(UPLOADS_DIR)), name="uploads")

(FRONTEND_DIR / "css").mkdir(parents=True, exist_ok=True)
(FRONTEND_DIR / "js").mkdir(parents=True, exist_ok=True)
app.mount("/css", StaticFiles(directory=str(FRONTEND_DIR / "css")), name="css")
app.mount("/js", StaticFiles(directory=str(FRONTEND_DIR / "js")), name="js")


@app.get("/")
def serve_root():
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/{page_name}.html")
def serve_html_page(page_name: str):
    allowed_pages = {"index", "home", "messages", "groups", "profile"}
    if page_name not in allowed_pages:
        raise HTTPException(status_code=404, detail="Page not found.")
    file_path = FRONTEND_DIR / f"{page_name}.html"
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Page file not found.")
    return FileResponse(file_path)
