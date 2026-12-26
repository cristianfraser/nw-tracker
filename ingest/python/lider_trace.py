"""Always-on per-run trace of the Lider BCI fetcher (docs/ingest-diagnostics-plan.md §3c, §5).

The same layout as the TypeScript fetchers' `ingest/src/trace.ts`, under `cfraser/lider-traces/<stamp>/`:
gzipped frame HTML at the end of each stage (scripts and password values dropped, tokens masked),
the bank's JSON answers the script keeps, `network.jsonl.gz` (one line per request event for the
whole session, appended as each event happens so a killed run keeps it), `console.jsonl.gz`,
`summary.json` and, for a failed run, the empty `FAILED` mark that keeps the folder longer.

Observation, never the job: no write here raises into the fetch (each is guarded and logs
`[lider] trace skipped (...)`), and nothing waits without a bound. Request headers, request bodies
and query strings are never recorded. Traces hold real bank data: they stay under `cfraser/`
(gitignored whole), never committed, never a fixture as they are.

Everything here is stdlib only and takes the `cfraser/` root as a parameter, so the tests need no
browser and no real data.
"""

from __future__ import annotations

import gzip
import json
import re
import shutil
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

SITE = "lider"
TRACE_DIR_NAME = f"{SITE}-traces"
# Successful runs' traces are kept this long, failed runs' longer (`TRACE_KEEP_DAYS` in trace.ts).
TRACE_KEEP_DAYS = {"ok": 7, "failed": 60}
FAILED_MARK = "FAILED"
SCREENSHOT_TIMEOUT_MS = 15_000
# Covered in every screenshot: a page that failed on the filled form still shows it.
PASSWORD_FIELD = 'input[type="password"], input[formcontrolname="pass"]'
CONSOLE_TEXT_MAX = 2000
CONSOLE_TYPES = ("error", "warning")
MAX_KEPT_LINES = 20_000

# The figures the feed takes from `consultasaldos` (stand-in names) and the answer's key for each.
BALANCE_FIGURES: dict[str, str] = {
    "cupo_utilizado_clp": "cupoutilpesos",
    "cupo_disponible_clp": "cupodisppesos",
    "cupo_utilizado_usd": "cupoutildolar",
    "cupo_disponible_usd": "cupodispdolar",
}


# ── redaction ─────────────────────────────────────────────────────────────────────────────────────

def mask_tokens(text: str) -> str:
    """Bearer-token-shaped strings, JWTs and JSON values under a token-named key (trace.ts `maskTokens`)."""
    text = re.sub(r"Bearer\s+[A-Za-z0-9._~+/=-]{12,}", "Bearer «token»", text, flags=re.I)
    text = re.sub(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*", "«token»", text)
    return re.sub(
        r'("(?:[A-Za-z_]*token|authorization|bearer|api[_-]?key|client[_-]?secret)"\s*:\s*)"[^"]*"',
        lambda m: f'{m.group(1)}"«token»"',
        text,
        flags=re.I,
    )


def sanitize_html(html: str) -> str:
    """A page's HTML without script contents, password-field values and the bot check's answer, tokens masked (trace.ts `sanitizeHtml`)."""
    html = re.sub(r"<script\b[^>]*>[\s\S]*?</script>", "<script>«dropped»</script>", html, flags=re.I)
    html = re.sub(
        r"""(<input\b[^>]*\btype\s*=\s*["']?password["']?[^>]*?)\bvalue\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)""",
        lambda m: f'{m.group(1)}value="«redacted»"',
        html,
        flags=re.I,
    )
    html = re.sub(
        r"""<input\b[^>]*\bcf-turnstile-response\b[^>]*>""",
        '<input name="cf-turnstile-response" value="«redacted»">',
        html,
        flags=re.I,
    )
    return mask_tokens(html)


REDACTED_SEGMENT = "«id»"
MAX_SEGMENT = 64
MAX_WORD = 32
MAX_PIECE = 24
MAX_DIGITS = 4
# Three printed digits in base64, and the short pieces of a camelCase word (redactUrl.ts says why).
BASE64_DIGITS = re.compile(r"[MNO][DTjz][AEIMQUYcgk][w-z0-5]")
SHORT_PIECES = frozenset(("a", "by", "cc", "de", "el", "en", "fn", "id", "in", "is", "la", "of", "on", "to", "un", "y"))


def _is_word(word: str) -> bool:
    """Whether a word reads as one: each piece between capitals has a vowel and no long run of consonants."""
    if re.fullmatch(r"[0-9]{1,4}", word):
        return True
    if len(word) > MAX_WORD or not re.fullmatch(r"[A-Za-z]+[0-9]{0,2}", word) or BASE64_DIGITS.search(word):
        return False
    letters = word.rstrip("0123456789")
    if len(letters) <= 4 and re.fullmatch(r"[A-Z]?[a-z]+", letters):
        return True
    if re.fullmatch(r"[A-Z]{1,12}", letters):
        return True

    def reads(piece: str) -> bool:
        if piece.lower() in SHORT_PIECES:
            return True
        if re.fullmatch(r"[A-Z]+", piece):
            return 1 < len(piece) <= 4
        return (3 <= len(piece) <= MAX_PIECE and re.search(r"[aeiou]", piece, re.I) is not None
                and re.search(r"[b-df-hj-np-tv-z]{5}", piece, re.I) is None)

    return all(reads(p) for p in re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+", letters))


def _is_name(segment: str) -> bool:
    if segment == "":
        return True
    if len(segment) > MAX_SEGMENT or len(re.findall(r"[0-9]", segment)) > MAX_DIGITS:
        return False
    words = [w for w in re.split(r"[_.-]+", segment) if w]
    return bool(words) and all(_is_word(w) for w in words)


def mask_path(path: str) -> str:
    """A URL path as a log keeps it: a segment that is no name is replaced whole (ingest/src/redactUrl.ts)."""
    return "/".join(seg if seg == REDACTED_SEGMENT or _is_name(seg) else REDACTED_SEGMENT for seg in path.split("/"))


def url_without_query(url: str) -> str:
    """`url` with its query string, fragment and credentials dropped and its path redacted. Anything that
    is no http(s) address keeps its scheme alone. Never raises: a log line goes through it."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return f"{url.split(':', 1)[0]}:{REDACTED_SEGMENT}"
    if not parts.scheme:
        return mask_path(parts.path)
    if parts.scheme not in ("http", "https"):
        return f"{parts.scheme}:{REDACTED_SEGMENT}"
    return f"{parts.scheme}://{parts.netloc.rpartition('@')[2]}{mask_path(parts.path)}"


# As `URL_IN_TEXT` in redactUrl.ts, which says what ends an address.
URL_IN_TEXT = re.compile(
    r"""(?:(?:https?|wss?)://|https?%3A%2F%2F|\bdata:[\w.+-]+/[\w.+-]+[;,])(?:«id»|[^\s"<>\\«»])*""", re.I)


def redact_urls_in(text: str) -> str:
    """Every address inside a text, as a log may print it (a route fragment is kept)."""
    def one(match: re.Match[str]) -> str:
        whole = match.group(0)
        url = re.sub(r"[.,;:!?'`)\]}*|]+$", "", whole)
        tail = whole[len(url):]
        encoded = re.match(r"https?(?=%3A)", url, re.I)
        if encoded:
            return encoded.group(0) + REDACTED_SEGMENT + tail
        redacted = url_without_query(url)
        route = url.partition("#")[2].split("?")[0]
        if route.startswith("/") and redacted.startswith("http") and not redacted.endswith(f":{REDACTED_SEGMENT}"):
            redacted += f"#{mask_path(route)}"
        return redacted + tail

    return URL_IN_TEXT.sub(one, text)


def print_redacted_traceback(kind: type[BaseException], err: BaseException, tb: Any) -> None:
    """`sys.excepthook` of the fetcher: a browser error quotes the address it was on."""
    print(redact_urls_in(mask_tokens("".join(traceback.format_exception(kind, err, tb)))), end="", file=sys.stderr, flush=True)


# ── lines ─────────────────────────────────────────────────────────────────────────────────────────

def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def network_line(at: str, step: str | None, event: str, method: str | None, url: str,
                 resource_type: str | None = None, status: int | None = None,
                 content_type: str | None = None, failure: str | None = None) -> dict[str, Any]:
    """One request event; keys that do not apply are left out."""
    parts = urlsplit(url)
    line: dict[str, Any] = {"at": at, "step": step, "event": event}
    for key, value in (("method", method), ("host", parts.hostname or ""), ("path", mask_path(parts.path)),
                       ("resource_type", resource_type), ("status", status),
                       ("content_type", content_type), ("failure", failure)):
        if value is not None:
            line[key] = value
    return line


def navigated_line(at: str, step: str | None, url: str, is_main: bool) -> dict[str, Any]:
    """A frame navigation: the `#fragment` route is kept (the site is a single-page app), the query is not."""
    parts = urlsplit(url)
    # Only a route fragment («#/my-card») is kept: any other fragment may carry a token.
    route = parts.fragment.split("?")[0]
    path = mask_path(parts.path) + (f"#{mask_path(route)}" if route.startswith("/") else "")
    return {"at": at, "step": step, "event": "navigated", "host": parts.hostname or "", "path": path,
            "frame": "main" if is_main else "sub"}


def console_line(at: str, kind: str, text: str, url: str | None = None) -> dict[str, Any]:
    line: dict[str, Any] = {"at": at, "type": kind, "text": redact_urls_in(mask_tokens(text))[:CONSOLE_TEXT_MAX]}
    if url:
        line["url"] = url_without_query(url)
    return line


def balances_requests(lines: list[dict[str, Any]], endpoint: str) -> list[str]:
    """What happened to an endpoint's requests, from the network lines whose path ends in it."""
    return [
        " ".join(str(line[k]) for k in ("method", "event", "status", "content_type", "failure") if line.get(k) is not None)
        for line in lines
        if line.get("event") != "navigated" and str(line.get("path", "")).rstrip("/").rsplit("/", 1)[-1] == endpoint
    ]


def bank_endpoints_seen(lines: list[dict[str, Any]], bank_host: str) -> list[str]:
    """The last path segment of every request to the bank's API host, sorted and unique."""
    return sorted({
        str(line["path"]).rstrip("/").rsplit("/", 1)[-1]
        for line in lines
        if line.get("event") != "navigated" and bank_host in str(line.get("host", "")) and line.get("path")
    })


# ── the page read beside the API answer (§5.3): mechanism only ──────────────────────────────────

PageReader = Callable[[], dict[str, Any]]


def page_reads(balances_body: Any, readers: dict[str, PageReader] | None = None) -> list[dict[str, Any]]:
    """One entry per figure the feed takes from `consultasaldos`: whether the answer carries it and what the
    page printed. Evidence only — never the data, never a failure. No saved page exists yet, so no reader is
    registered and every page side is `no_selector`; a later change passes `readers[figure]`, a function
    returning `{"status": "read", "printed": str, "value": number}`, `{"status": "not_found"}` or
    `{"status": "unreadable", "printed": str}`. A reader that raises is recorded as `unreadable`."""
    out = []
    for figure, key in BALANCE_FIGURES.items():
        value = balances_body.get(key) if isinstance(balances_body, dict) else None
        api = "present" if isinstance(value, str) and value.strip() else "missing"
        reader = (readers or {}).get(figure)
        if reader is None:
            page: dict[str, Any] = {"status": "no_selector"}
        else:
            try:
                page = reader()
                if not isinstance(page, dict) or page.get("status") not in ("read", "not_found", "unreadable"):
                    page = {"status": "unreadable", "printed": ""}
            except Exception:
                page = {"status": "unreadable", "printed": ""}
        out.append({"figure": figure, "api": api, "page": page})
    return out


# ── the writer ────────────────────────────────────────────────────────────────────────────────────

def assert_inside(root: Path, target: Path) -> Path:
    """Throws unless `target` is inside the personal-data root: the only place a trace may be written."""
    base = root.resolve()
    resolved = target.resolve()
    if resolved != base and base not in resolved.parents:
        raise ValueError(f"trace path {resolved} is outside {base}: refusing to write")
    return resolved


def trace_root(cfraser: Path) -> Path:
    return assert_inside(cfraser, cfraser / TRACE_DIR_NAME)


def _reason(err: BaseException) -> str:
    return f"{type(err).__name__}: {str(err).splitlines()[0] if str(err) else ''}"


class LiderTrace:
    """The run's trace folder. A disabled instance (the folder could not be made) is a no-op."""

    def __init__(self, cfraser: Path, stamp: str, noise: re.Pattern[str] | None = None,
                 log: Callable[[str], None] = print) -> None:
        self.cfraser = cfraser
        self.dir: Path | None = assert_inside(cfraser, trace_root(cfraser) / stamp)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.noise = noise
        self.log = log
        self.step: str | None = None
        self.lines: list[dict[str, Any]] = []
        self._seq = 0

    @classmethod
    def open(cls, cfraser: Path, stamp: str, noise: re.Pattern[str] | None = None,
             log: Callable[[str], None] = print) -> "LiderTrace":
        """Prunes old folders, then makes this run's. Never raises: failure gives a disabled trace."""
        try:
            prune_traces(cfraser, log=log)
        except Exception as e:
            log(f"[lider] trace skipped (prune: {_reason(e)})")
        try:
            return cls(cfraser, stamp, noise, log)
        except Exception as e:
            log(f"[lider] trace skipped (folder: {_reason(e)})")
            return cls.disabled(cfraser, noise, log)

    @classmethod
    def disabled(cls, cfraser: Path, noise: re.Pattern[str] | None = None,
                 log: Callable[[str], None] = print) -> "LiderTrace":
        """A trace that records nothing (the modes that keep their own captures)."""
        off = object.__new__(cls)
        off.cfraser, off.dir, off.noise, off.log, off.step, off.lines, off._seq = cfraser, None, noise, log, None, [], 0
        return off

    @property
    def enabled(self) -> bool:
        return self.dir is not None

    def _guard(self, what: str, fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except Exception as e:
            self.log(f"[lider] trace skipped ({what}: {_reason(e)})")
            return None

    def _next_name(self, name: str) -> str:
        self._seq += 1
        return f"{self._seq:04d}-{name}"

    def _put(self, name: str, data: str | bytes) -> None:
        assert self.dir is not None
        raw = data.encode() if isinstance(data, str) else data
        (self.dir / self._next_name(name)).write_bytes(gzip.compress(raw))

    # every JSON answer from the bank's API host the script keeps
    def write_call(self, endpoint: str, url: str, status: int | None, body: Any) -> None:
        if not self.enabled:
            return
        label = re.sub(r"[^A-Za-z0-9_-]+", "_", endpoint)[:60] or "call"
        call = {"endpoint": endpoint, "url": url_without_query(url), "status": status, "responseBody": body,
                "receivedAt": utc_now_iso()}
        self._guard(f"call {label}", lambda: self._put_json(label, {"step": self.step, "context": None, "call": call}))

    def _put_json(self, label: str, doc: Any) -> None:
        assert self.dir is not None
        text = mask_tokens(json.dumps(doc, indent=1, ensure_ascii=False))
        (self.dir / self._next_name(f"{label}.json.gz")).write_bytes(gzip.compress(text.encode()))

    # each frame's HTML at the end of a stage; a failed stage also keeps the page's text and a screenshot
    def write_stage(self, page: Any, stage: str, ok: bool) -> None:
        if not self.enabled:
            return
        mark = "end" if ok else "FAILED"

        def frames() -> None:
            for i, frame in enumerate(page.frames):
                try:
                    html = frame.content()
                except Exception:
                    continue
                self._put(f"{stage}-{mark}-frame{i}.html.gz", sanitize_html(html))

        self._guard(f"stage {stage} html", frames)
        if ok:
            return
        self._guard(f"stage {stage} text", lambda: self._put(
            f"{stage}-FAILED.txt.gz", mask_tokens(page.inner_text("body", timeout=5_000))))

        def shot() -> None:
            assert self.dir is not None
            page.screenshot(path=str(self.dir / self._next_name(f"{stage}-FAILED.png")), full_page=True,
                            timeout=SCREENSHOT_TIMEOUT_MS, mask=[page.locator(PASSWORD_FIELD)])

        self._guard(f"stage {stage} screenshot", shot)

    # the two jsonl logs, appended per event
    def _append(self, name: str, line: dict[str, Any]) -> None:
        assert self.dir is not None
        with open(self.dir / name, "a", encoding="utf-8") as f:
            f.write(json.dumps(line, ensure_ascii=False) + "\n")
            f.flush()

    def _noisy(self, url: str) -> bool:
        return bool(self.noise and self.noise.search(urlsplit(url).hostname or ""))

    def network_event(self, event: str, method: str | None, url: str, resource_type: str | None = None,
                      status: int | None = None, content_type: str | None = None,
                      failure: str | None = None) -> None:
        if not self.enabled or self._noisy(url):
            return

        def go() -> None:
            line = network_line(utc_now_iso(), self.step, event, method, url, resource_type, status, content_type, failure)
            if len(self.lines) < MAX_KEPT_LINES:
                self.lines.append(line)
            self._append("network.jsonl", line)

        self._guard("network event", go)

    def navigated(self, url: str, is_main: bool) -> None:
        if not self.enabled or self._noisy(url):
            return

        def go() -> None:
            line = navigated_line(utc_now_iso(), self.step, url, is_main)
            if len(self.lines) < MAX_KEPT_LINES:
                self.lines.append(line)
            self._append("network.jsonl", line)

        self._guard("navigation", go)

    def console_event(self, kind: str, text: str, url: str | None = None) -> None:
        if not self.enabled or (kind != "pageerror" and kind not in CONSOLE_TYPES):
            return
        self._guard("console event", lambda: self._append("console.jsonl", console_line(utc_now_iso(), kind, text, url)))

    # the end of the run
    def finish(self, summary: dict[str, Any], failed: bool | None = None) -> None:
        """Gzips the logs, marks a failed run, writes `summary.json` (with the file count)."""
        if not self.enabled:
            return
        assert self.dir is not None
        for name in ("network.jsonl", "console.jsonl"):
            plain = self.dir / name
            if plain.exists():
                def gz(plain: Path = plain) -> None:
                    with open(plain, "rb") as src, gzip.open(f"{plain}.gz", "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    plain.unlink()
                self._guard(f"gzip {name}", gz)
        if failed is None:
            failed = not summary.get("ok", False)

        def mark_and_summary() -> None:
            assert self.dir is not None
            if failed:
                (self.dir / FAILED_MARK).write_text("")
            files = len(list(self.dir.iterdir()))
            (self.dir / "summary.json").write_text(
                redact_urls_in(json.dumps({**summary, "files": files}, ensure_ascii=False, indent=2)))

        self._guard("summary", mark_and_summary)


def prune_traces(cfraser: Path, now: float | None = None, log: Callable[[str], None] = print) -> list[str]:
    """Removes trace folders past their retention (7 days, 60 when they hold `FAILED`); returns the names."""
    root = trace_root(cfraser)
    if not root.exists():
        return []
    now = time.time() if now is None else now
    removed: list[str] = []
    for d in sorted(root.iterdir()):
        try:
            if not d.is_dir():
                continue
            # A run that never wrote its summary was killed: kept as long as a failed one.
            failed = (d / FAILED_MARK).exists() or not (d / "summary.json").exists()
            days = TRACE_KEEP_DAYS["failed"] if failed else TRACE_KEEP_DAYS["ok"]
            if now - d.stat().st_mtime > days * 86_400:
                shutil.rmtree(assert_inside(cfraser, d))
                removed.append(d.name)
        except Exception as e:
            log(f"[lider] trace skipped (prune {d.name}: {_reason(e)})")
    return removed
