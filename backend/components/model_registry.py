"""Register the complete SQLAlchemy ORM graph for non-web processes.

FastAPI imports many domain modules through routers, which historically made mapper
registration an accidental side effect of the web composition root. Standalone
workers and integration tools must not depend on that import order.
"""

from sqlalchemy.orm import configure_mappers

from components.user import model as _user_model  # noqa: F401
from components.room import model as _room_model  # noqa: F401
from components.message import model as _message_model  # noqa: F401
from components.message import reaction_model as _message_reaction_model  # noqa: F401
from components.message import e2ee_model as _message_e2ee_model  # noqa: F401
from components.message import e2ee_attachment_model as _message_e2ee_attachment_model  # noqa: F401
from components.message import encryption_policy_model as _message_encryption_policy_model  # noqa: F401
from components.device import model as _device_model  # noqa: F401
from components.device import crypto_model as _device_crypto_model  # noqa: F401
from components.device import directory_transparency_model as _device_directory_transparency_model  # noqa: F401

from components.identity import model as _identity_model  # noqa: F401
from components.media import quota_model as _media_quota_model  # noqa: F401
from components.media import asset_model as _media_asset_model  # noqa: F401
from components.space import model as _space_model  # noqa: F401
from components.social import availability_model as _social_availability_model  # noqa: F401
from components.moderation import model as _moderation_model  # noqa: F401
from components.moderation import ai_model as _moderation_ai_model  # noqa: F401
from components.moderation import lexicon_model as _moderation_lexicon_model  # noqa: F401
from components.moderation import abuse_model as _moderation_abuse_model  # noqa: F401
from components.moderation import media_model as _moderation_media_model  # noqa: F401
from components.transcription import model as _transcription_model  # noqa: F401
from components.reputation import model as _reputation_model  # noqa: F401
from components.engagement import model as _engagement_model  # noqa: F401
from components.engagement import occurrence_model as _occurrence_model  # noqa: F401
from components.engagement import round_model as _round_model  # noqa: F401
from components.achievement import model as _achievement_model  # noqa: F401
from components.notification import model as _notification_model  # noqa: F401
from components.support import model as _support_model  # noqa: F401


def ensure_models_registered() -> None:
    configure_mappers()
