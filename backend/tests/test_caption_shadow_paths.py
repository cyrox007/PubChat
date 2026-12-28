"""Current WebSocket write entry points; isolated fake uploads and no external delivery."""
import unittest
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException
from views.messenger import ws_handlers as dm
from views.rooms import ws_handlers as room


class CaptionShadowPathTests(unittest.IsolatedAsyncioTestCase):
    async def test_messenger_caption_before_save_and_no_duplicate_inspection(self):
        for content_type, caption, expected in (
            *( (t, "caption", "media_caption") for t in ("file", "image", "video", "voice", "audio") ),
            ("image", "  ", None), ("file", None, None), ("text", " ", "messenger_plaintext"),
            ("unknown", "encrypted-or-unknown", None),
        ):
            with self.subTest(content_type=content_type, caption=caption):
                uid = uuid4()
                db = MagicMock()
                ws = SimpleNamespace(send_json=AsyncMock())
                calls = []
                async def preflight(*args, **kwargs):
                    calls.append("preflight")
                    self.assertEqual(args, (db, caption))
                    self.assertEqual(kwargs, {"surface": expected, "operation": "send"})
                def persist(*args):
                    calls.append("upload")
                    return {}, [], 0
                async def save(_db, payload):
                    calls.append("save")
                    self.assertEqual(payload["content"], caption)
                    return {"uid": str(uuid4())}
                frame = {"receiver_uid": str(uid), "frontId": "f", "content_type": content_type, "content": caption}
                with ExitStack() as stack:
                    stack.enter_context(patch.object(dm, "_enforce_capability", AsyncMock(return_value=True)))
                    stack.enter_context(patch.object(dm, "_dm_allowed", AsyncMock(return_value=True)))
                    claim = stack.enter_context(patch.object(dm.realtime_service, "claim_event", AsyncMock(return_value=True)))
                    stack.enter_context(patch.object(dm, "private_manager", MagicMock(send_to_user=AsyncMock(), send_to_specific_user=AsyncMock())))
                    check = stack.enter_context(patch.object(dm, "inspect_plaintext_write", AsyncMock(side_effect=preflight)))
                    stack.enter_context(patch.object(dm, "_persist_private_message_media", side_effect=persist))
                    stack.enter_context(patch.object(dm.PrivateMessage, "create_private_message", side_effect=save))
                    stack.enter_context(patch.object(dm.PrivateMessage, "find_by_front_id", AsyncMock(return_value={"uid": "existing"})))
                    stack.enter_context(patch.object(dm, "detect_dm_recipient_burst", AsyncMock()))
                    await dm.handle_send_private_message(frame, uid, db, ws)
                    self.assertEqual(calls, (["preflight"] if expected else []) + ["upload", "save"])
                    self.assertEqual(check.await_count, int(expected is not None))
                    claim.return_value = False
                    await dm.handle_send_private_message(frame, uid, db, ws)
                    self.assertEqual(calls, (["preflight"] if expected else []) + ["upload", "save"])

    async def test_space_file_caption_precedes_upload_and_persistence(self):
        for content_type, caption, expected in (("file", "caption", True), ("image", "caption", True), ("video", "caption", True), ("image", " ", False), ("file", None, False)):
            with self.subTest(content_type=content_type, caption=caption):
                calls = []
                db, ws = MagicMock(), SimpleNamespace(send_json=AsyncMock())
                async def preflight(*args, **kwargs):
                    calls.append("preflight")
                    self.assertEqual(args, (db, caption))
                    self.assertEqual(kwargs, {"surface": "media_caption", "operation": "send"})
                def upload(*args, **kwargs):
                    calls.append("upload")
                    return [{"url": "/synthetic", "size": 1}]
                async def save(_db, payload):
                    calls.append("save")
                    self.assertEqual(payload["content"], caption)
                    return {"uid": str(uuid4())}
                with ExitStack() as stack:
                    claim = stack.enter_context(patch.object(room, "_claim_client_event", AsyncMock(return_value=True)))
                    check = stack.enter_context(patch.object(room, "inspect_plaintext_write", AsyncMock(side_effect=preflight)))
                    stack.enter_context(patch.object(room, "save_message_files", side_effect=upload))
                    stack.enter_context(patch.object(room.realtime_service, "allow_cost", AsyncMock(return_value=True)))
                    stack.enter_context(patch.object(room.Message, "create_message", side_effect=save))
                    stack.enter_context(patch.object(room, "_deliver_saved_room_message", AsyncMock()))
                    frame = {"frontId": "f", "content_type": content_type, "content": caption, "media_metadata": {"files": ["synthetic"]}}
                    ru, uid = uuid4(), uuid4()
                    await room.handle_file_message(frame, ru, uid, db, ws)
                    self.assertEqual(calls, (["preflight"] if expected else []) + ["upload", "save"])
                    self.assertEqual(check.await_count, int(expected))
                    claim.return_value = False
                    await room.handle_file_message(frame, ru, uid, db, ws)
                    self.assertEqual(calls, (["preflight"] if expected else []) + ["upload", "save"])

    async def test_failed_caption_preflight_does_not_save_media_and_releases_event(self):
        error = HTTPException(status_code=503, detail={"error_type": "lexicon_revision_not_found"})
        for module in (room, dm):
            with self.subTest(module=module.__name__), ExitStack() as stack:
                uid, other = uuid4(), uuid4()
                db, ws = MagicMock(), SimpleNamespace(send_json=AsyncMock())
                frame = {"frontId": "f", "receiver_uid": str(other), "content_type": "image", "content": "caption", "media_metadata": {"files": ["synthetic"]}}
                stack.enter_context(patch.object(module, "inspect_plaintext_write", AsyncMock(side_effect=error)))
                if module is room:
                    stack.enter_context(patch.object(room, "_claim_client_event", AsyncMock(return_value=True)))
                    release = stack.enter_context(patch.object(room, "_release_client_event", AsyncMock()))
                    upload = stack.enter_context(patch.object(room, "save_message_files"))
                    save = stack.enter_context(patch.object(room.Message, "create_message", AsyncMock()))
                    await room.handle_file_message(frame, other, uid, db, ws)
                else:
                    stack.enter_context(patch.object(dm, "_enforce_capability", AsyncMock(return_value=True)))
                    stack.enter_context(patch.object(dm, "_dm_allowed", AsyncMock(return_value=True)))
                    stack.enter_context(patch.object(dm.realtime_service, "claim_event", AsyncMock(return_value=True)))
                    release = stack.enter_context(patch.object(dm.realtime_service, "release_event", AsyncMock()))
                    upload = stack.enter_context(patch.object(dm, "_persist_private_message_media"))
                    save = stack.enter_context(patch.object(dm.PrivateMessage, "create_private_message", AsyncMock()))
                    await dm.handle_send_private_message(frame, uid, db, ws)
                release.assert_awaited_once()
                upload.assert_not_called()
                save.assert_not_awaited()
                self.assertEqual(ws.send_json.await_args.args[0]["error_type"], "lexicon_revision_not_found")
