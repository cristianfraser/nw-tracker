import { apiHref } from "./api";

/** Binary download through fetch ; errors surface as JSON `error`. */
export async function downloadFile(path: string): Promise<void> {
  const res = await fetch(apiHref(path));
  if (!res.ok) {
    const text = await res.text();
    let message = text || res.statusText;
    try {
      // json-ok: best-effort error message: not JSON keeps the raw text
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error) message = parsed.error;
    } catch {
      // non-JSON error body; keep raw text
    }
    throw new Error(message);
  }
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "export.xlsx";
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
