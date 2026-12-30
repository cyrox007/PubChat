"""A small W3C WebDriver smoke using Apple's own macOS safaridriver."""
import base64
import json
import struct
import tempfile
import time
import uuid
import zlib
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



def fixture_png():
    """Deterministic 32×32 RGB image; no real user file or image dependency."""
    def chunk(name, data):
        payload = name + data
        return struct.pack("!I", len(data)) + payload + struct.pack("!I", zlib.crc32(payload))

    size = 32
    scanline = b"\0" + bytes([34, 120, 200]) * size
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack("!IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(scanline * size))
            + chunk(b"IEND", b""))


def matching_raster_signature(probe):
    """Only public fixture MIME and a 12-byte raster signature are considered."""
    signature = probe.get("header", "")
    mime = probe.get("mime", "")
    return ((mime == "image/png" and signature.startswith("89504e470d0a1a0a"))
            or (mime == "image/jpeg" and signature.startswith("ffd8ff"))
            or (mime == "image/webp" and signature.startswith("52494646") and signature[16:24] == "57454250")
            or (mime == "image/gif" and signature[:12] in ("474946383761", "474946383961")))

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

    def fixture_image_probe():
        # The source and preview were created solely by the synthetic scenario.
        # Never return a Blob URL, full file contents, filename, or user data.
        return wd("POST", "/execute/async", {"script": """
            const finish = arguments[arguments.length - 1];
            const el = document.querySelector('.composer-file img');
            const preview = {present: !!el, complete: el?.complete ?? false,
                width: el?.naturalWidth ?? 0, height: el?.naturalHeight ?? 0};
            const inspect = async blob => ({mime: blob.type, size: blob.size,
                header: [...new Uint8Array(await blob.slice(0,12).arrayBuffer())]
                    .map(n => n.toString(16).padStart(2,'0')).join('')});
            const work = async () => {
                let source = window.__nativeSyntheticPhoto ?? null;
                if (window.__nativeSyntheticPhotoPending) {
                    source = await Promise.race([window.__nativeSyntheticPhotoPending,
                        new Promise(resolve => setTimeout(() => resolve({error:'source_timeout'}), 3000))]);
                }
                if (el) {
                    const abort = new AbortController();
                    const timer = setTimeout(() => abort.abort(), 3000);
                    try {
                        const response = await fetch(el.currentSrc || el.src, {signal:abort.signal});
                        Object.assign(preview, await inspect(await response.blob()));
                    } catch(error) { preview.error = error?.name || 'blob_read_failed'; }
                    finally { clearTimeout(timer); }
                }
                return {source, preview};
            };
            Promise.race([work(),new Promise(resolve=>setTimeout(()=>resolve({
                source:window.__nativeSyntheticPhoto??null,preview,error:'probe_timeout'}),8000))])
                .then(finish, error=>finish({source:window.__nativeSyntheticPhoto??null,preview,error:error?.name||'probe_failed'}));
        """, "args": []})

    def neutral_file_probe(path, clear):
        # Use Safari's actual file input/Send Keys without the product handler.
        # A fresh file is selected for each probe to avoid a cached first read.
        js("""
            document.querySelector('#native-file-probe')?.remove();
            const input = document.createElement('input');
            input.id = 'native-file-probe'; input.type = 'file';
            input.accept = 'image/png'; input.multiple = true;
            input.style.cssText = 'position:fixed;left:8px;top:80px;z-index:3000';
            document.body.append(input);
        """)
        try:
            enter('#native-file-probe', str(path.resolve()), visible=False)
            return wd("POST", "/execute/async", {"script": """
                const clear = arguments[0], finish = arguments[arguments.length - 1];
                const input = document.querySelector('#native-file-probe');
                const file = input?.files?.[0];
                if (!file) {finish({error:'missing_file'});return;}
                const metadata = {mime:file.type,size:file.size,cleared:clear};
                if (clear) input.value = '';
                const read = file.slice(0,12).arrayBuffer()
                    .then(bytes=>({...metadata,header:
                        [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,'0')).join('')}))
                    .catch(error=>({...metadata,error:error?.name||'source_read_failed'}));
                Promise.race([read,new Promise(resolve=>setTimeout(()=>resolve({...metadata,error:'read_timeout'}),5000))])
                    .then(finish);
            """, "args": [clear]})
        finally:
            js("document.querySelector('#native-file-probe')?.remove()")

    def enter(selector, text, visible=True):
        element = wait(selector, lambda: js("""
          const el = document.querySelector(arguments[0]);
          return el && !el.disabled && (!arguments[1] || el.getClientRects().length) ? el : null;
        """, selector, visible))
        return wd("POST", "/element/" + element[ELEMENT] + "/value", {"text": text})

    def click(selector, text=None):
        element = wait(text or selector, lambda: js("""
          return [...document.querySelectorAll(arguments[0])].find(el =>
              el.getClientRects().length && getComputedStyle(el).visibility === 'visible' && !el.disabled &&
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
        # A canonical workspace path avoids ambiguous /var symlinks in a
        # macOS driver upload. Retain the actual file-input selection contract.
        with tempfile.TemporaryDirectory(dir=Path.cwd().resolve()) as tmp:
            before = Path(tmp, "neutral-before.png")
            after = Path(tmp, "neutral-after.png")
            before.write_bytes(fixture_png())
            after.write_bytes(fixture_png())
            neutral = {
                "retainedInput": neutral_file_probe(before, False),
                "clearedInput": neutral_file_probe(after, True),
            }
            print("Synthetic native Safari neutral file probe:", json.dumps(neutral), flush=True)
            picker_readable = all(matching_raster_signature(result) and
                                  result.get("size") == len(fixture_png())
                                  for result in neutral.values())
            # This verdict is separate from application pipeline validation.
            # Neither a browser-created File nor a native desktop Safari run
            # proves that a physical iPhone file picker works.
            print("Native WebDriver file selection capability: " +
                  ("PASS (both neutral file reads)" if picker_readable else
                   "BLOCKED (neutral file bytes unavailable; physical picker NOT verified)"),
                  flush=True)
            js("""
                window.__nativeSyntheticPhoto = null;
                window.__nativeSyntheticPhotoPending = null;
                const readSource = event => {
                    const input = event.target;
                    const file = input.matches?.('.composer input[type=file]') && input.files?.[0];
                    if (!file || file.name !== 'native-safari.png') return;
                    document.removeEventListener('change', readSource, true);
                    window.__nativeSyntheticPhoto = {mime:file.type,size:file.size};
                    window.__nativeSyntheticPhotoPending = file.slice(0,12).arrayBuffer()
                        .then(bytes=>Object.assign(window.__nativeSyntheticPhoto,{header:
                            [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,'0')).join('')}))
                        .catch(error=>Object.assign(window.__nativeSyntheticPhoto,{error:error?.name||'source_read_failed'}));
                };
                document.addEventListener('change', readSource, true);
            """)
            # Exercise the actual application's DOM input handler with a real
            # File constructed by Safari itself, independent of OS file access.
            # No product-code override, direct upload/API request or mocked ACK.
            assert js("""
                const input = document.querySelector('.composer input[type=file]');
                if (!input || input.disabled) return false;
                const bytes = Uint8Array.from(atob(arguments[0]), ch => ch.charCodeAt(0));
                const file = new File([bytes], 'native-safari.png', {type:'image/png'});
                const transfer = new DataTransfer();
                transfer.items.add(file);
                input.files = transfer.files;
                if (input.files.length !== 1 || input.files[0].size !== bytes.length) return false;
                input.dispatchEvent(new Event('input', {bubbles:true}));
                input.dispatchEvent(new Event('change', {bubbles:true}));
                return true;
            """, base64.b64encode(fixture_png()).decode('ascii')), "Safari DOM synthetic File selection failed"
            print("Native Safari application pipeline: browser-created synthetic File via DOM input change (NOT OS picker)", flush=True)
            wait("selected image draft decoded", lambda: js("""
                const image = document.querySelector('.composer-file img');
                return !!image && image.complete && image.naturalWidth > 0;
            """))
            probe = fixture_image_probe()
            print("Synthetic native Safari photo probe:", json.dumps(probe), flush=True)
            assert probe.get("source", {}).get("mime") == "image/png", "Synthetic source MIME mismatch"
            assert probe["source"]["size"] == len(fixture_png()), "Synthetic source size mismatch"
            assert matching_raster_signature(probe["source"]), "Synthetic source signature mismatch"
            assert matching_raster_signature(probe["preview"]), "Prepared preview MIME/signature mismatch"
            assert probe["preview"]["width"] > 0 and probe["preview"]["height"] > 0
            info = 'button[aria-label="Открыть информацию о пространстве"]'
            close = '.space-panel button[aria-label="Закрыть панель"]'

            def panel_open(expected):
                return js("""
                    const toggle = document.querySelector(arguments[0]);
                    const panel = document.querySelector('.space-panel');
                    return !!toggle && !!panel &&
                        (toggle.getAttribute('aria-expanded') === 'true') === arguments[1] &&
                        (getComputedStyle(panel).visibility === 'visible') === arguments[1];
                """, info, expected)

            def assert_draft():
                assert js("return document.querySelector(arguments[0]).value", composer) == "Unsent Safari draft"
                assert js("return document.querySelectorAll('.composer-file').length") == 1

            # Desktop sidebar is docked. Its in-panel close control is
            # intentionally hidden above 1100px (messaging-ux.css).
            wait("desktop viewport >1100", lambda: js("return innerWidth > 1100"))
            click(info)
            wait("desktop sidebar open", lambda: panel_open(True))
            assert js("return getComputedStyle(document.querySelector(arguments[0])).display", close) == "none"
            click(info)
            wait("desktop sidebar closed", lambda: panel_open(False))
            assert_draft()
            print("PASS desktop sidebar toggle preserves draft and selected image", flush=True)

            # A narrow *native Safari window*, not a claimed physical iPhone:
            # the overlay exposes its own real close control.
            wd("POST", "/window/rect", {"width": 900, "height": 800})
            wait("narrow viewport <=1100", lambda: js("return innerWidth <= 1100"))
            click(info)
            wait("narrow sidebar open", lambda: panel_open(True))
            click(close)
            wait("narrow sidebar closed", lambda: panel_open(False))
            assert_draft()
            print("PASS narrow sidebar close preserves draft and selected image", flush=True)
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
        print("PASS native Safari registration, route, realtime reload, draft retention, synthetic File ACK and persisted image")
        print("Physical iPhone/Safari file picker: NOT VERIFIED; separate physical acceptance required")
    except Exception:
        # Only synthetic accounts and fixture image are used. Do not collect
        # DOM text, IDs, storage, URLs with object identifiers, or network logs.
        # Record the small set of structural states needed to explain a failure.
        try:
            state = js("""
                const visible = el => !!el && el.getClientRects().length > 0 &&
                    getComputedStyle(el).visibility === 'visible';
                const describe = selector => {
                    const el = document.querySelector(selector);
                    return {present: !!el, visible: visible(el),
                        display: el ? getComputedStyle(el).display : null,
                        expanded: el?.getAttribute('aria-expanded') ?? null};
                };
                return {viewport: [innerWidth, innerHeight],
                    onSpace: location.pathname.startsWith('/spaces/'),
                    onMessenger: location.pathname === '/messenger',
                    onRegistration: location.pathname === '/registration',
                    info: describe('button[aria-label="Открыть информацию о пространстве"]'),
                    panel: describe('.space-panel'),
                    close: describe('.space-panel button[aria-label="Закрыть панель"]'),
                    composer: describe('.composer'),
                    selectedImages: document.querySelectorAll('.composer-file').length,
                    storedImages: document.querySelectorAll('.media-message__images img').length,
                    deliveryNotice: !!document.querySelector('.composer__delivery')};
            """)
            # Probe only the synthetic selection, never an arbitrary image.
            if state.get("onSpace"):
                try:
                    state["syntheticPhoto"] = fixture_image_probe()
                except Exception as probe_error:
                    state["syntheticPhoto"] = {"error":type(probe_error).__name__}
            evidence = Path("native-safari-failure")
            evidence.mkdir(exist_ok=True)
            (evidence / "state.json").write_text(json.dumps(state, ensure_ascii=False, indent=2))
            print("Safari failure structure:", json.dumps(state, ensure_ascii=False), flush=True)
            (evidence / "page.png").write_bytes(base64.b64decode(wd("GET", "/screenshot")))
        except Exception as diagnostic_error:
            print("Safari failure diagnostic unavailable:", type(diagnostic_error).__name__, flush=True)
        raise
    finally:
        wd("DELETE", "")


if __name__ == "__main__":
    main()
