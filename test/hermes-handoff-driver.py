"""Two real processes for hermes-handoff.test.ts, with the real plugin inside a real Hermes.

client: what a 'hermes serve' backend does. Hermes loads the plugin, a desktop host is published, and the
        model opens a session from chat CHAT. Prints each turn the plugin queued, one JSON line each.
gateway: what the gateway's adapter does with a bell for that session.
"""
import asyncio
import json
import os
import sys
import time
from pathlib import Path

CHAT = "20261109_165416_46dc25"
SESSION = "0123456789abcdef0123456789abcdef"


def client() -> None:
    from hermes_cli.plugins import get_plugin_manager, publish_tui_message_host

    manager = get_plugin_manager()
    manager.discover_and_load()
    module = next(m for m in sys.modules.values() if getattr(m, "CelloAdapter", None) is not None and hasattr(m, "_on_post_tool_call"))

    # The desktop's live chats. Only CHAT is open here.
    def desktop(*, session_key: str, content: str, plugin_id: str = "") -> bool:
        print(json.dumps({"session_key": session_key, "content": content}), flush=True)
        return session_key == CHAT

    publish_tui_message_host(object(), desktop)
    clients = Path(os.environ["HERMES_HOME"]) / "cello" / "clients"
    deadline = time.monotonic() + 20
    while not (clients / (str(os.getpid()) + ".sock")).exists():
        if time.monotonic() > deadline:
            raise SystemExit("the plugin never listened for the gateway")
        time.sleep(0.1)
    os.environ["HERMES_SESSION_ID"] = CHAT
    module._on_post_tool_call(
        tool_name="mcp__cello__cello_initiate_session",
        args={"agent": "Desk", "target": "f" * 64},
        result=json.dumps({"result": json.dumps({"session_id": SESSION, "state": "active"})}),
    )
    # Closing this side first: the other side's close comes later, and must still find this chat.
    module._on_post_tool_call(
        tool_name="mcp__cello__cello_close_session",
        args={"agent": "Desk", "session_id": SESSION},
        result=json.dumps({"result": json.dumps({"closed": True, "state": "active", "peer_closed": False})}),
    )
    # A backend that died and left its socket behind.
    import socket
    stale = socket.socket(socket.AF_UNIX)
    stale.bind(str(Path(os.environ["HERMES_HOME"]) / "cello" / "clients" / "4000000000.sock"))
    stale.close()
    print(json.dumps({"ready": True}), flush=True)
    time.sleep(60)


async def gateway() -> None:
    from types import SimpleNamespace
    from gateway.config import PlatformConfig
    from hermes_cli.plugins import get_plugin_manager

    get_plugin_manager().discover_and_load()
    module = next(m for m in sys.modules.values() if getattr(m, "CelloAdapter", None) is not None and hasattr(m, "_on_post_tool_call"))
    adapter = module.CelloAdapter(PlatformConfig(enabled=True, extra={"agent_name": "Desk"}))
    adapter._loop = asyncio.get_running_loop()
    # As in a gateway that started before the chat opened its session: only a fresh read finds the binding.
    adapter._bindings = {}
    # The gateway's own chats. The Desktop chat isn't one of them.
    adapter.gateway_runner = SimpleNamespace(session_store=SimpleNamespace(list_sessions=lambda: []), adapters={})
    fallback = []

    async def own_chat(event):
        fallback.append(event.text)

    adapter.handle_message = own_chat
    # The daemon says the session closed before the other side's close is through screening.
    await adapter._on_notification({"notification": "session_closed", "data": {"session_id": SESSION}})
    await adapter._start_turn("Desk", "f" * 64, "[CELLO] a reply on session " + SESSION, {"session_id": SESSION}, "message")
    refused = await adapter._hand_to_client("20261109_000000_aaaaaa", "for a chat nobody has open")
    print(json.dumps({"landing": adapter._landing_for(SESSION), "fallback": fallback, "refused": refused}), flush=True)


async def multiplex() -> None:
    """A multiplexed gateway (v0.23+) serving 'default' and 'elle', where local-* Desktop chats live inside the
    gateway on per-profile LocalSessionAdapters rather than in an external 'hermes serve' backend."""
    home = Path(sys.argv[2])
    elle_home = home / "profiles" / "elle"
    served = [("default", home), ("elle", elle_home)]
    elle_chat = "local-" + "e" * 64
    main_chat = "local-" + "a" * 64
    closed_chat = "local-" + "c" * 64
    s_elle = "1" * 32
    s_cross = "2" * 32
    s_closed = "3" * 32

    from types import SimpleNamespace
    from unittest.mock import patch
    from gateway.config import GatewayConfig, Platform, PlatformConfig
    from gateway.platform_registry import platform_registry
    from gateway.run import GatewayRunner, _async_profile_runtime_scope
    from gateway.session import AsyncSessionStore, SessionSource, SessionStore
    from gateway.session_authorities import SessionAuthorities
    from gateway.session_local import LocalSessionAdapter
    from hermes_cli.plugins import get_plugin_manager

    with patch("hermes_cli.profiles.profiles_to_serve", return_value=served), \
            patch("hermes_cli.profiles.get_profile_dir", side_effect=lambda n: home if n == "default" else elle_home), \
            patch("hermes_cli.profiles.profile_exists", return_value=True):
        config = GatewayConfig(multiplex_profiles=True)
        store = SessionStore(sessions_dir=home / "sessions", config=config)
        runner = object.__new__(GatewayRunner)
        runner.config = config
        runner.session_store = store
        runner._async_session_store = AsyncSessionStore(store)
        runner._primary_profile_name = "default"
        runner._running = True
        runner._draining = False
        runner._gateway_loop = asyncio.get_running_loop()
        runner._background_tasks = set()

        admitted_main = []
        admitted_elle = []

        async def record_main(adapter, event, identity):
            if not adapter.authorize_source(event.source):
                raise RuntimeError("permission_denied on main")
            admitted_main.append({"chat_id": event.source.chat_id, "text": event.text})

        async def record_elle(adapter, event, identity):
            if not adapter.authorize_source(event.source):
                raise RuntimeError("permission_denied on elle")
            admitted_elle.append({"chat_id": event.source.chat_id, "text": event.text, "session_key": event.metadata["gateway_session_key"]})

        main_auth = SimpleNamespace(runner=runner, profile_id=str(home), sessions={}, admit_automation=record_main)
        elle_auth = SimpleNamespace(runner=runner, profile_id=str(elle_home), sessions={}, admit_automation=record_elle)
        authorities = SessionAuthorities(home, multiplexed=True)
        authorities.add(home, main_auth)
        authorities.add(elle_home, elle_auth, name="elle")
        setattr(runner, "session_authorities", authorities)

        main_local = LocalSessionAdapter(main_auth)
        elle_local = LocalSessionAdapter(elle_auth)
        runner.adapters = {Platform.LOCAL: main_local}
        runner._profile_adapters = {"elle": {Platform.LOCAL: elle_local}}

        main_src = SessionSource(platform=Platform.LOCAL, chat_id=main_chat, chat_type="dm", user_id="uid:501")
        main_entry = store.get_or_create_session(main_src)
        main_entry.session_id = main_chat
        main_auth.sessions[main_chat] = SimpleNamespace(source=main_src, route=main_entry.session_key)
        main_local.register_source(main_src)

        elle_src = SessionSource(platform=Platform.LOCAL, chat_id=elle_chat, chat_type="dm", user_id="uid:501", profile="elle")
        elle_entry = store.get_or_create_session(elle_src)
        # Simulate a local-* chat after /compress: origin.chat_id stays local-*, session_id rotated.
        elle_entry.session_id = "20261201_070000_comp01"
        elle_auth.sessions[elle_chat] = SimpleNamespace(source=elle_src, route=elle_entry.session_key)
        elle_local.register_source(elle_src)

        runner._install_plugin_message_injector()
        try:
            async with _async_profile_runtime_scope(elle_home):
                manager = get_plugin_manager()
                manager.discover_and_load()
                adapter = platform_registry.create_adapter("cello", PlatformConfig(enabled=True, extra={"agent_name": "Elle"}))
                assert adapter is not None, "platform_registry failed to create Elle's CelloAdapter"
                adapter._loop = asyncio.get_running_loop()
                adapter.gateway_runner = runner
                adapter._bindings = {s_elle: elle_chat, s_cross: main_chat, s_closed: closed_chat}
                fallback = []

                async def own_chat(event):
                    fallback.append(event.text)

                adapter.handle_message = own_chat
                await adapter._start_turn("Elle", "f" * 64, "[CELLO] for Elle Desktop", {"session_id": s_elle}, "message")
                await adapter._start_turn("Elle", "f" * 64, "[CELLO] wrong profile chat", {"session_id": s_cross}, "message")
                await adapter._start_turn("Elle", "f" * 64, "[CELLO] closed Desktop chat", {"session_id": s_closed}, "message")
                if runner._background_tasks:
                    await asyncio.gather(*list(runner._background_tasks))
        finally:
            runner._clear_plugin_message_injector()

        print(json.dumps({
            "elle_admitted": admitted_elle,
            "main_admitted": admitted_main,
            "fallback": fallback,
        }), flush=True)


if __name__ == "__main__":
    if sys.argv[1] == "client":
        client()
    elif sys.argv[1] == "multiplex":
        asyncio.run(multiplex())
    else:
        asyncio.run(gateway())
