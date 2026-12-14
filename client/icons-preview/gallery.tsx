// Dev-only page: every icon component, live from the source files. Open /icons-preview/ on the dev server.
import type { ComponentType, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles/tokens.css";

type AnyIcon = ComponentType<Record<string, unknown>>;
const modules = import.meta.glob<Record<string, unknown>>("../src/components/icons/*.tsx", { eager: true });
const groups: Record<"regular" | "pixel" | "parcel", [string, AnyIcon][]> = { regular: [], pixel: [], parcel: [] };
for (const [path, mod] of Object.entries(modules)) {
  const file = path.split("/").pop()!;
  if (file === "pixelIcon.tsx" || file === "iconProps.ts") continue;
  const group = file === "pixelIcons.tsx" ? "pixel" : file === "ParcelIcons.tsx" ? "parcel" : "regular";
  for (const [name, value] of Object.entries(mod)) if (typeof value === "function") groups[group].push([name, value as AnyIcon]);
}
const small = [...groups.parcel, ...groups.pixel];

const Art = ({ label, zoom, children }: { label: string; zoom?: number; children: ReactNode }) => (
  <figure>
    <span className="art" style={zoom ? { width: zoom * 16, height: zoom * 16 } : undefined}>
      <span style={zoom ? { display: "flex", transform: `scale(${zoom})` } : { display: "flex" }}>{children}</span>
    </span>
    <figcaption>{label}</figcaption>
  </figure>
);

/** A drawing family: the same object at each size it has (the parcel at 11 and 9, the card flat and upright). */
const family = (name: string): string => name.replace(/(Small|Upright)?(Pixel)?Icon$/, "");

function Gallery() {
  const families = new Map<string, [string, AnyIcon][]>();
  for (const entry of small) families.set(family(entry[0]), [...(families.get(family(entry[0])) ?? []), entry]);
  return (
    <main>
      <h1>Icons</h1>
      <h2>Small marks</h2>
      <p>One row per object: each of its drawings at real size, in the muted and green tints, then ×6.</p>
      {[...families].map(([name, members]) => (
        <div className="line" key={name}>
          <span className="name">{name}</span>
          {members.map(([n, C]) => (
            <span className="set" key={n}>
              <Art label={n.replace("Icon", "")}><C /></Art>
              <Art label="muted"><span className="muted"><C /></span></Art>
              <Art label="green"><span className="pos"><C /></span></Art>
              <Art label="×6" zoom={6}><C /></Art>
            </span>
          ))}
        </div>
      ))}
      <h2>Regular</h2>
      <p>One row per icon: 13, 14 and 16 px (the sizes the app uses), muted at 14, then ×2 and ×4.</p>
      {groups.regular.map(([n, C]) => (
        <div className="line" key={n}>
          <span className="name">{n.replace("Icon", "")}</span>
          <span className="set">
            {[13, 14, 16].map((size) => <Art key={size} label={`${size}`}><C size={size} /></Art>)}
            <Art label="14 muted"><span className="muted"><C size={14} /></span></Art>
            <Art label="×2"><C size={28} /></Art>
            <Art label="×4"><C size={56} /></Art>
          </span>
        </div>
      ))}
    </main>
  );
}

const style = document.createElement("style");
style.textContent = `
body{margin:0;background:var(--bg,#0c0f14);color:var(--text,#e8edf4);font:13px "DM Sans",system-ui,sans-serif}
main{padding:24px;max-width:1100px}
h1{font-size:18px;margin:0 0 8px}h2{color:var(--muted,#8b98a8);font-size:14px;margin:28px 0 6px}p{color:var(--muted,#8b98a8);margin:0 0 8px;font-size:12px}
.line{display:flex;flex-wrap:wrap;align-items:center;gap:12px 24px;padding:8px 0;border-top:1px solid var(--border,#2a3544)}
.name{width:120px;flex:none}
.set{display:flex;align-items:flex-end;gap:22px;width:330px}
figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:5px;min-width:28px}
figcaption{font-size:9px;color:var(--muted,#8b98a8);white-space:nowrap}
.art{display:flex;align-items:center;justify-content:center;min-height:16px}
.muted{color:var(--muted,#8b98a8);display:flex}.pos{color:var(--positive,#34d399);display:flex}
`;
document.head.append(style);
createRoot(document.getElementById("root")!).render(<Gallery />);
