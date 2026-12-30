import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from starlette.websockets import WebSocketDisconnect

from views.messenger import ws_handlers as dm
from views.rooms import ws_handlers as room
from views.realtime.ws_auth import heartbeat_ack_frame, send_realtime_ready


class RealtimeHeartbeatAckTests(unittest.IsolatedAsyncioTestCase):
    def test_only_bounded_integer_on_explicit_heartbeat_is_echoed(self):
        for item in (None, True, False, 0, -1, 2147483648, 'secret', 1.2, {}, []):
            self.assertIsNone(heartbeat_ack_frame({'type':'heartbeat','heartbeat_id':item}))
        self.assertIsNone(heartbeat_ack_frame({'type':'pong','heartbeat_id':1}))
        self.assertIsNone(heartbeat_ack_frame({'action':'heartbeat','heartbeat_id':1}))
        self.assertEqual(heartbeat_ack_frame({'type':'heartbeat','heartbeat_id':2147483647,'extra':'private'}),
                         {'type':'heartbeat_ack','heartbeat_id':2147483647})

    async def test_ready_advertises_optional_capability(self):
        for target in ('room','messenger'):
            ws=SimpleNamespace(send_json=AsyncMock())
            self.assertTrue(await send_realtime_ready(ws,target))
            frame=ws.send_json.await_args.args[0]
            self.assertEqual(frame['protocol'],2)
            self.assertIs(frame['heartbeat_ack'],True)
            self.assertEqual(frame['target'],target)

    async def test_both_handlers_ack_after_touch_only_to_current_socket(self):
        for module,manager_name in ((room,'manager'),(dm,'private_manager')):
            with self.subTest(target=manager_name):
                frames=[{'type':'heartbeat'}, {'type':'pong','heartbeat_id':2},
                        {'type':'heartbeat','heartbeat_id':'private'},
                        {'type':'heartbeat','heartbeat_id':8}, WebSocketDisconnect(1000)]
                ws=SimpleNamespace(receive_json=AsyncMock(side_effect=frames))
                events=[]
                async def touch(socket):
                    self.assertIs(socket,ws);events.append('touch')
                async def ack(socket,frame):
                    self.assertIs(socket,ws);events.append(frame)
                manager=SimpleNamespace(touch_connection=AsyncMock(side_effect=touch),
                                        send_to_specific_user=AsyncMock(side_effect=ack))
                with patch.object(module,manager_name,manager),patch.object(module,'release_realtime_session',AsyncMock()):
                    if module is dm:
                        async def refresh(socket,user):
                            self.assertIs(socket,ws);events.append('refresh')
                        with patch.object(dm,'_refresh_active_dialog_context',AsyncMock(side_effect=refresh)):
                            with self.assertRaises(WebSocketDisconnect):
                                await dm.handle_private_messages(ws,uuid4(),object())
                        self.assertEqual(events,['touch','refresh']*4+[{'type':'heartbeat_ack','heartbeat_id':8}])
                    else:
                        with self.assertRaises(WebSocketDisconnect):
                            await room.process_incoming_messages(ws,uuid4(),uuid4(),object())
                        self.assertEqual(events,['touch']*4+[{'type':'heartbeat_ack','heartbeat_id':8}])
                manager.send_to_specific_user.assert_awaited_once()

    async def test_revoked_touch_never_acknowledged(self):
        for module,manager_name in ((room,'manager'),(dm,'private_manager')):
            ws=SimpleNamespace(receive_json=AsyncMock(return_value={'type':'heartbeat','heartbeat_id':1}))
            manager=SimpleNamespace(touch_connection=AsyncMock(side_effect=WebSocketDisconnect(4003)),send_to_specific_user=AsyncMock())
            with patch.object(module,manager_name,manager),patch.object(module,'release_realtime_session',AsyncMock()):
                with self.assertRaises(WebSocketDisconnect):
                    if module is dm: await dm.handle_private_messages(ws,uuid4(),object())
                    else: await room.process_incoming_messages(ws,uuid4(),uuid4(),object())
            manager.send_to_specific_user.assert_not_awaited()
