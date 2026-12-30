"""A small W3C WebDriver smoke using Apple's own macOS safaridriver."""
import base64
import json
import tempfile
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

DRIVER = "http://127.0.0.1:4444"
# Do not allow this test to register users or create content on a public host.
APP = "http://127.0.0.1:4173"
ELEMENT = "element-6066-11e4-a52e-4f735466cecf"


def command(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = Request(DRIVER + path, data=data, method=method,
                      headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=30) as response:
            return json.load(response)["value"]
    except HTTPError as exc:
        # Keep driver response bodies (which could carry session data) out of CI.
        code = json.load(exc).get("value", {}).get("error", "unknown error")
        raise RuntimeError(f"WebDriver: {code}") from None


def wait(description, predicate):
    until = time.monotonic() + 16
    while time.monotonic() < until:
        result = predicate()
        if result:
            return result
        time.sleep(0.2)
    raise AssertionError(f"Safari timed out: {description}")


def main():
    def driver_ready():
        try:
            return command("GET", "/status").get("ready")
        except URLError:
            return False

    wait("driver readiness", driver_ready)
    session = command("POST", "/session", {"capabilities": {
        "alwaysMatch": {"browserName": "safari"},
    }})
    prefix = "/session/" + session["sessionId"]

    def wd(method, path, body=None):
        return command(method, prefix + path, body)

    def js(script, *args):
        return wd("POST", "/execute/sync", {"script": script, "args": args})

    def enter(selector, text, visible=True):
        element = wait(selector, lambda: js("""
          const el = document.querySelector(arguments[0]);
          return el && !el.disabled && (!arguments[1] || el.getClientRects().length) ? el : null;
        """, selector, visible))
        return wd("POST", "/element/" + element[ELEMENT] + "/value", {"text": text})

    def click(selector, text=None):
        element = wait(text or selector, lambda: js("""
          return [...document.querySelectorAll(arguments[0])].find(el =>
              el.getClientRects().length && !el.disabled &&
              (arguments[1] === null || el.textContent.trim() === arguments[1])) || null;
        """, selector, text))
        return wd("POST", "/element/" + element[ELEMENT] + "/click", {})

    try:
        caps = session["capabilities"]
        assert caps["browserName"].lower() == "safari"
        print(f"Native Safari {caps['browserVersion']}", flush=True)
        wd("POST", "/window/rect", {"width": 1280, "height": 800})
        wd("POST", "/url", {"url": APP + "/registration"})
        enter('input[autocomplete="nickname"]', "Native Safari CI")
        enter('input[autocomplete="username"]', "safari" + uuid.uuid4().hex[:12])
        click("form.auth-form button[type=submit]", "Продолжить")
        enter('input[aria-label="Пароль"]', "BrowserGate-2026!")
        enter('input[type=password]:not([aria-label])', "BrowserGate-2026!")
        click("form.auth-form button[type=submit]", "Войти в PubChat")
        wait("authenticated shell", lambda: js(
            "return location.pathname === '/' && !!document.querySelector('.persona-trigger')"))
        click('a[href="/messenger"]')
        connected = "return !!document.querySelector('.dm-shell .connection-chip--connected')"
        wait("Messenger realtime ready", lambda: js(connected))
        wd("POST", "/refresh", {})
        wait("Messenger realtime ready after full reload", lambda: js(connected))
        assert js("return location.pathname") == "/messenger"
        wd("POST", "/url", {"url": APP + "/"})
        click("button", "Создать пространство")
        enter('[role=dialog] input', "Native Safari draft check")
        click('[role=dialog] button', "Создать пространство")
        wait("Space realtime ready", lambda: js(
            "return location.pathname.startsWith('/spaces/') && !!document.querySelector('.connection-chip--connected')"))
        composer = '.composer [placeholder="Сообщение"]'
        enter(composer, "Unsent Safari draft")
        with tempfile.TemporaryDirectory() as tmp:
            image = Path(tmp, "native-safari.png")
            image.write_bytes(base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jpfQAAAAASUVORK5CYII="))
            enter('.composer input[type=file]', str(image), visible=False)
            wait("selected image draft", lambda: js("return !!document.querySelector('.composer-file')"))
            click('button[aria-label="Открыть информацию о пространстве"]')
            click('button[aria-label="Закрыть панель"]')
            assert js("return document.querySelector(arguments[0]).value", composer) == "Unsent Safari draft"
            assert js("return document.querySelectorAll('.composer-file').length") == 1
            click('.composer button[aria-label="Отправить"]')
            wait("attachment send acknowledged", lambda: js(
                "return document.querySelector(arguments[0])?.value === '' && "
                "!document.querySelector('.composer__delivery, .composer-file')", composer))
            wd("POST", "/refresh", {})
            wait("server-persisted image visible after reload", lambda: js("""
                return [...document.querySelectorAll('.message')].some(message =>
                    message.textContent.includes('Unsent Safari draft') &&
                    [...message.querySelectorAll('.media-message__images img')].some(image =>
                        image.complete && image.naturalWidth > 0));
            """))
        print("PASS registration, route, realtime reload, draft retention and persisted image")
    finally:
        wd("DELETE", "")


if __name__ == "__main__":
    main()
