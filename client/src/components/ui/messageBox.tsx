/**
 * The app's own confirm, prompt and alert boxes, for a theme whose `--message-boxes` trait is
 * `app`; under `native` they are the browser's (`window.confirm` / `window.prompt`), as before.
 * Call sites await one promise either way. The boxes render in their own root on `<body>`, made on
 * first use, so no page or shell has to mount a host; each is a `ModalDrawer`, which stacks over
 * a dialog that is already open.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { Button, Input } from "@crfrsr/ui";
import { useTranslation } from "../../i18n";
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";
import { MessageContent, type DialogIconKind } from "./DialogIcon";
import { MessageActions } from "./MessageActions";
import { ModalDrawer } from "./ModalDrawer";
import styles from "./messageBox.module.css";

export type MessageBoxStyle = "native" | "app";
export const messageBoxStyle = themeStore((get: TraitReader): MessageBoxStyle =>
  oneOf("--message-boxes", get("--message-boxes"), ["native", "app"])
);
export const useMessageBoxStyle = messageBoxStyle.use;

type Request = { id: number; title: string; message: string; resolve: (value: string | boolean | null) => void } & (
  | { kind: "alert"; icon: DialogIconKind }
  | { kind: "confirm"; icon: DialogIconKind }
  | { kind: "prompt"; initial: string }
);
type NewRequest = Request extends infer R ? (R extends Request ? Omit<R, "id" | "resolve"> : never) : never;

let queue: readonly Request[] = [];
let nextId = 1;
let mounted = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const publish = (next: readonly Request[]) => {
  queue = next;
  listeners.forEach((l) => l());
};

function ask(request: NewRequest): Promise<string | boolean | null> {
  if (!mounted) {
    mounted = true;
    const host = document.createElement("div");
    document.body.appendChild(host);
    createRoot(host).render(<MessageBoxHost />);
  }
  return new Promise((resolve) => publish([...queue, { ...request, id: nextId++, resolve }]));
}

/** Yes or No. `title` names the act; a confirm that destroys something keeps the `warning` icon. */
export async function confirmBox({ title, message, icon = "warning" }: { title: string; message: string; icon?: DialogIconKind }): Promise<boolean> {
  if (messageBoxStyle.get() === "native") return window.confirm(message);
  return (await ask({ kind: "confirm", title, message, icon })) === true;
}

/** `window.prompt`'s contract: the text on OK (empty included), `null` on Cancel. */
export async function promptBox({ title, message, initial = "" }: { title: string; message: string; initial?: string }): Promise<string | null> {
  if (messageBoxStyle.get() === "native") return window.prompt(message, initial);
  const answer = await ask({ kind: "prompt", title, message, initial });
  return typeof answer === "string" ? answer : null;
}

/** One OK button. Under `native` there is no such box: callers draw their own line instead. */
export async function alertBox({ title, message, icon }: { title: string; message: string; icon: DialogIconKind }): Promise<void> {
  await ask({ kind: "alert", title, message, icon });
}

function MessageBoxHost() {
  const current = useSyncExternalStore(subscribe, () => queue)[0];
  return current ? <Box key={current.id} request={current} /> : null;
}

function Box({ request }: { request: Request }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const answer = useRef<string | boolean | null>(null);
  const [text, setText] = useState(request.kind === "prompt" ? request.initial : "");
  const inputRef = useRef<HTMLInputElement>(null);
  const defaultRef = useRef<HTMLButtonElement>(null);

  // After the dialog's own open (a child's effect runs first): the field, else the default button.
  useEffect(() => {
    if (inputRef.current) inputRef.current.select();
    else defaultRef.current?.focus();
  }, []);

  const answerWith = (value: string | boolean | null) => {
    answer.current = value;
    setOpen(false);
  };
  const closed = () => {
    publish(queue.filter((r) => r.id !== request.id));
    request.resolve(answer.current);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    answerWith(request.kind === "prompt" ? text : true);
  };

  const okLabel = request.kind === "confirm" ? t("messageBox.yes") : t("messageBox.ok");
  const cancelLabel = request.kind === "confirm" ? t("messageBox.no") : t("common.cancel");

  return (
    <ModalDrawer open={open} onClose={closed} title={request.title} closeAriaLabel={t("common.close")} presentation="modal" className={styles.box}>
      <form onSubmit={submit}>
        <div className={styles.content}>
          {request.kind === "prompt" ? (
            <label className={styles.prompt}>
              <span>{request.message}</span>
              <Input ref={inputRef} type="text" value={text} onChange={(e) => setText(e.target.value)} />
            </label>
          ) : (
            <MessageContent icon={request.icon}>
              <p className={styles.message}>{request.message}</p>
            </MessageContent>
          )}
        </div>
        <MessageActions>
          {request.kind === "alert" ? null : (
            <Button variant="secondary" size="sm" onClick={() => answerWith(request.kind === "prompt" ? null : false)}>
              {cancelLabel}
            </Button>
          )}
          <Button ref={defaultRef} type="submit" variant="primary" size="sm" data-default="">
            {okLabel}
          </Button>
        </MessageActions>
      </form>
    </ModalDrawer>
  );
}
