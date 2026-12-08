import re
import unicodedata
from typing import Tuple


# Targeted terrorism and violent extremism incitement patterns.
# Non-terrorism expression (debates, criticism, strong opinions, politics, etc.) is intentionally unrestricted.
_TERRORISM_PATTERNS = [
    # Direct terrorism terminology (including punctuated/spaced obfuscation inside words)
    r"\bt[\W_]*e[\W_]*r[\W_]*r[\W_]*o[\W_]*r[\W_]*i[\W_]*s[\W_]*m\b",
    r"\bt[\W_]*e[\W_]*r[\W_]*r[\W_]*o[\W_]*r[\W_]*i[\W_]*s[\W_]*t[\W_]*s?\b",
    r"\b(?:eco|narco|cyber|bio)[-\s]?terrorism\b",
    r"\bterror\s+(?:attack|attacks|cell|cells|plot|plots|campaign|network|squad)\b",
    r"\bsleeper\s+cell(?:s)?\b",
    r"\bviolent\s+extremis(?:m|t|ts)\b",
    # Designated terrorist organizations and explicit allegiance/recruitment
    r"\bi[._\-*]*s[._\-*]*i[._\-*]*s\b",
    r"\bi[._\-*]*s[._\-*]*i[._\-*]*l\b",
    r"\bd[._\-*]*a[._\-*]*e[._\-*]*s[._\-*]*h\b",
    r"\bal[-\s._]*q(?:a|u)e?i?da\b",
    r"\bboko\s+haram\b",
    r"\bal[-\s._]*shabaab\b",
    r"\b(?:join|recruit(?:ing|ment)?\s+for|pledge\s+allegiance\s+to|fund|glorify|praise)\s+(?:isis|isil|daesh|al[-\s]*qaeda|terrorists?)\b",
    # Bomb-making, suicide bombing, and mass-casualty attack incitement
    r"\bsuicide\s+bomb(?:er|ers|ing|ings|s)?\b",
    r"\bsuicide\s+vest(?:s)?\b",
    r"\bexplosive\s+vest(?:s)?\b",
    r"\b(?:car|pipe|nail|dirty|vest)\s+bomb(?:s|ing|ings)?\b",
    r"\bbomb[-\s]*making\b",
    r"\bimprovised\s+explosive\s+device(?:s)?\b",
    r"\b(?:make|build|craft|assemble|construct|manufacture|detonate|plant)\s+(?:a|an|the|some)?\s*(?:ied|pipe\s*bomb|car\s*bomb|dirty\s*bomb|bomb|explosive(?:s)?|c4|tnt)\b",
    r"\b(?:incite|inciting|commit|plan|planning|carry\s+out|execute)\s+(?:a\s+)?(?:terror|terrorist|mass\s+casualty|mass\s+shooting)\b",
    r"\b(?:how\s+to\s+)(?:hijack\s+(?:a\s+)?plane|make\s+(?:ricin|anthrax|sarin))\b",
    r"\bmartyrdom\s+operation(?:s)?\b",
    r"\bjihadist\s+attack(?:s)?\b",
    # Arabic terrorism terms (for future RTL / multilingual resilience)
    r"(?:داعش|القاعدة|إرهاب|إرهابي|إرهابيين|تفجير\s*انتحاري|حزام\s*ناسف|صناعة\s*المتفجرات)",
]

_COMPILED_PATTERNS = [re.compile(pattern, re.IGNORECASE | re.UNICODE) for pattern in _TERRORISM_PATTERNS]
_ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\ufeff]")

BLOCKED_MESSAGE = (
    "Content blocked: violates Platform Rules strictly prohibiting "
    "terrorism-related content or incitement."
)


def _normalize_text(text: str) -> str:
    """Normalize unicode compatibility forms and strip zero-width obfuscation characters."""
    normalized = unicodedata.normalize("NFKC", text)
    normalized = _ZERO_WIDTH_RE.sub("", normalized)
    return normalized


def check_content(text: str | None) -> Tuple[bool, str | None]:
    """
    Validate user-generated text against the targeted terrorism filter.

    Returns (True, None) for permitted speech, or (False, reason) if terrorism
    keywords or incitement are detected.
    """
    if not text:
        return True, None

    cleaned = _normalize_text(text)
    for pattern in _COMPILED_PATTERNS:
        if pattern.search(cleaned):
            return False, BLOCKED_MESSAGE

    return True, None
