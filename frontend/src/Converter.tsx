import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convert, detect, getTargets, type Format, type Info, type Options, type Target } from "./api";
import { DropBox, Modal, Progress, useFileDrop, useFilePicker, usePasteFiles } from "./components";
import { choicesFromTargets, Dropdown, FormatPanel, FormatPicker, type Choice } from "./FormatPicker";
import { Chevron, ConvertArrows, FileIcon } from "./icons";
import { useMediaInfo } from "./media";
import { groupsFor, hasOptions, OptionsFields } from "./OptionsPanel";
import { extensionLabel, formatBytes, isUnsupportedError, newId, runLimited, saveBlob, sizeChange, unsupportedText, zipBlobs } from "./util";

/** How many files convert at the same time. */
const PARALLEL = 2;

interface Item {
  id: string;
  file: File;
  format?: Format;
  targets: Target[];
  target: string | null;
  options: Options;
  status: "detecting" | "ready" | "working" | "done" | "error";
  upload: number;
  result?: { blob: Blob; url: string; fileName: string; size: number };
  error?: string;
  /** The file type can't be converted at all (shown as "Not supported"). */
  unsupported?: boolean;
}

/** Settings for a converter that is embedded in another page (PDF tools). */
export interface Preset {
  /** Only accept these extensions in the file picker, e.g. ".pdf". */
  accept?: string;
  /** Select this output format automatically ("same" = compress). */
  target?: string | "same";
  /** Hide the "Convert to" button: the target is fixed. */
  lockTarget?: boolean;
  /** Text for the empty drop area. */
  title: string;
  hint: string;
}

/**
 * The converter: an empty-state drop area, then a list of files, each with
 * its own output format and settings, and one Convert button for all of them.
 */
export function Converter({ info, preset, withHero, acceptPaste }: { info: Info | null; preset?: Preset; withHero?: boolean; acceptPaste?: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  const [picking, setPicking] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [zipping, setZipping] = useState(false);
  // "convert [from] to [to]" choice made before any file is added.
  const [want, setWant] = useState<{ from: string; to: string }>({ from: "", to: "" });
  const abort = useRef<AbortController | null>(null);

  const update = (id: string, patch: Partial<Item>) => setItems((list) => list.map((it) => (it.id === id ? { ...it, ...patch } : it)));

  function add(files: File[]) {
    const wanted = preset?.target ?? (want.to || undefined);
    const fresh: Item[] = files.map((file) => ({ id: newId(), file, targets: [], target: null, options: {}, status: "detecting", upload: 0 }));
    setItems((list) => [...list, ...fresh]);
    for (const item of fresh) {
      detect(item.file)
        .then(({ format, targets }) => {
          const ext = wanted === "same" ? format.ext : wanted;
          update(item.id, {
            format,
            targets,
            target: targets.some((t) => t.format.ext === ext) ? ext! : null,
            status: targets.length ? "ready" : "error",
            unsupported: targets.length === 0,
            error: targets.length ? undefined : unsupportedText(item.file.name, `${format.name} files`),
          });
        })
        .catch((e: Error) =>
          update(
            item.id,
            isUnsupportedError(e.message)
              ? { status: "error", unsupported: true, error: unsupportedText(item.file.name) }
              : { status: "error", error: e.message },
          ),
        );
    }
  }

  // Free download memory when the list goes away.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => () => itemsRef.current.forEach((it) => it.result && URL.revokeObjectURL(it.result.url)), []);

  // Paste screenshots, or files copied in Finder/Explorer.
  usePasteFiles(add, { enabled: acceptPaste });

  const accept = preset?.accept ?? (want.from ? "." + want.from : undefined);
  const picker = useFilePicker(add, { accept });
  const drop = useFileDrop(add);

  function remove(id: string) {
    const it = items.find((x) => x.id === id);
    if (it?.result) URL.revokeObjectURL(it.result.url);
    setItems((list) => list.filter((x) => x.id !== id));
  }

  function clear() {
    abort.current?.abort();
    items.forEach((it) => it.result && URL.revokeObjectURL(it.result.url));
    setItems([]);
  }

  /** A changed format or setting makes an earlier result stale. */
  function change(id: string, patch: Partial<Item>) {
    const it = items.find((x) => x.id === id);
    if (it?.result) URL.revokeObjectURL(it.result.url);
    update(id, { ...patch, status: "ready", result: undefined, error: undefined });
  }

  async function run() {
    const controller = new AbortController();
    abort.current = controller;
    const todo = items.filter((it) => it.target && it.targets.length && (it.status === "ready" || it.status === "error"));
    await runLimited(todo, PARALLEL, async (it) => {
      if (controller.signal.aborted) return;
      update(it.id, { status: "working", upload: 0, error: undefined });
      try {
        const { blob, fileName } = await convert(it.file, it.target!, it.options, (upload) => update(it.id, { upload }), controller.signal);
        update(it.id, { status: "done", result: { blob, fileName, size: blob.size, url: URL.createObjectURL(blob) } });
      } catch (e) {
        update(it.id, (e as Error).name === "AbortError" ? { status: "ready" } : { status: "error", error: (e as Error).message });
      }
    });
  }

  async function downloadAll() {
    setZipping(true);
    try {
      const done = items.filter((it) => it.result).map((it) => ({ name: it.result!.fileName, blob: it.result!.blob }));
      saveBlob(await zipBlobs(done), "akarbox-converted.zip");
    } finally {
      setZipping(false);
    }
  }

  const working = items.some((it) => it.status === "working");
  const pending = items.filter((it) => it.target && it.targets.length && (it.status === "ready" || it.status === "error")).length;
  const needsFormat = items.filter((it) => it.status === "ready" && !it.target).length;
  const done = items.filter((it) => it.status === "done").length;
  const pickingItem = items.find((it) => it.id === picking);
  const editingItem = items.find((it) => it.id === editing);

  if (items.length === 0) {
    const dropbox = (
      <DropBox
        title={preset ? preset.title : "Select your file to convert"}
        hint={preset ? preset.hint : "or drop it here, or paste with Ctrl+V / ⌘V. Several files at once is fine."}
        button="Select files"
        accept={accept}
        onFiles={add}
      />
    );
    if (!withHero) return dropbox;
    return (
      <div className="converter-start">
        <section className="hero" aria-labelledby="hero-title">
          <div className="hero-text">
            <h1 id="hero-title">Convert any file</h1>
            <p className="lead">
              Choose what to turn it into, drop the file, download the result.
              {info && ` This server handles ${new Set([...info.inputs, ...info.outputs]).size} formats across documents, images, audio, video, ebooks and archives,`}
              {info ? " and" : ""} every upload is deleted as soon as its conversion finishes.
            </p>
          </div>
          <FormatPair info={info} want={want} setWant={setWant} />
        </section>
        {dropbox}
      </div>
    );
  }

  return (
    <section className={"queue frame" + (drop.over ? " over" : "")} {...drop.handlers} aria-label="Files to convert">
      {picker.input}
      <ul className="rows">
        {items.map((it) => (
          <Row
            key={it.id}
            item={it}
            lockTarget={preset?.lockTarget}
            onPick={() => setPicking(it.id)}
            onSettings={() => setEditing(it.id)}
            onRemove={() => remove(it.id)}
          />
        ))}
      </ul>

      <div className="queue-actions">
        <button className="button" onClick={picker.open} disabled={working}>
          Add more files
        </button>
        <span className="spacer" />
        {!working && (
          <button className="button quiet" onClick={clear}>
            Clear list
          </button>
        )}
        {done > 1 && (
          <button className="button" onClick={downloadAll} disabled={zipping}>
            {zipping ? "Zipping" : `Download all as ZIP`}
          </button>
        )}
        {working ? (
          <button className="button" onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        ) : (
          <button className="button primary" onClick={run} disabled={pending === 0}>
            {pending > 1 ? `Convert ${pending} files` : "Convert"}
          </button>
        )}
      </div>
      {needsFormat > 0 && !working && (
        <p className="muted small hint-right">
          Choose an output format for {needsFormat === 1 ? "the file" : `${needsFormat} files`} first.
        </p>
      )}

      {pickingItem && (
        <FormatPicker
          open
          onClose={() => setPicking(null)}
          source={pickingItem.format}
          targets={pickingItem.targets}
          current={pickingItem.target}
          onPick={(ext) => change(pickingItem.id, { target: ext })}
        />
      )}
      {editingItem && (
        <SettingsDialog
          item={editingItem}
          count={items.length}
          onClose={() => setEditing(null)}
          onChange={(options) => change(editingItem.id, { options })}
          onApplyAll={() => {
            items.forEach((it) => it.id !== editingItem.id && change(it.id, { options: editingItem.options }));
            setEditing(null);
          }}
        />
      )}
    </section>
  );
}

/** FROM and TO cards with a format dropdown each, like a converter's front page. */
function FormatPair({ info, want, setWant }: { info: Info | null; want: { from: string; to: string }; setWant: (w: { from: string; to: string }) => void }) {
  const [open, setOpen] = useState<"from" | "to" | null>(null);
  const [targets, setTargets] = useState<Target[]>([]);
  useEffect(() => {
    setTargets([]);
    if (want.from) getTargets(want.from).then(setTargets).catch(() => setTargets([]));
  }, [want.from]);

  const inputs: Choice[] = useMemo(() => (info?.formats ?? []).filter((f) => info?.inputs.includes(f.ext)), [info]);
  const from = info?.formats.find((f) => f.ext === want.from);
  const to = info?.formats.find((f) => f.ext === want.to);
  const close = useCallback(() => setOpen(null), []);

  const card = (side: "from" | "to", f: Format | undefined, placeholder: string, disabled = false) => (
    <button
      className={"format-card" + (side === "to" && f ? " chosen" : "")}
      aria-expanded={open === side}
      aria-label={`${side === "from" ? "Convert from" : "Convert to"}: ${f ? f.ext.toUpperCase() : placeholder}`}
      disabled={disabled}
      onClick={() => setOpen(open === side ? null : side)}
    >
      <FileIcon category={f?.ext === "pdf" ? "pdf" : f?.category} />
      <span className="card-ext">{f ? f.ext.toUpperCase() : placeholder}</span>
      <Chevron />
    </button>
  );

  return (
    <div className="pair">
      <div className="pair-slot">
        {card("from", from, "ANY")}
        {open === "from" && (
          <Dropdown onClose={close}>
            <FormatPanel
              choices={inputs}
              current={want.from || null}
              onPick={(ext) => {
                setWant({ from: ext, to: "" });
                setOpen("to");
              }}
            />
          </Dropdown>
        )}
      </div>
      <div className="pair-link" aria-hidden="true">
        <span className="pair-icon">
          <ConvertArrows />
        </span>
        <span>to</span>
      </div>
      <div className="pair-slot">
        {card("to", to, "…", !want.from)}
        {open === "to" && from && (
          <Dropdown onClose={close} align="end">
            {targets.length === 0 ? (
              <p className="muted small panel-loading">Loading formats</p>
            ) : (
              <FormatPanel
                choices={choicesFromTargets(targets, from)}
                current={want.to || null}
                first={from.category}
                onPick={(ext) => {
                  setWant({ ...want, to: ext });
                  setOpen(null);
                }}
              />
            )}
          </Dropdown>
        )}
      </div>
    </div>
  );
}

function Row({ item, lockTarget, onPick, onSettings, onRemove }: { item: Item; lockTarget?: boolean; onPick: () => void; onSettings: () => void; onRemove: () => void }) {
  const { thumb, meta } = useMediaInfo(item.file, item.format);
  const target = item.targets.find((t) => t.format.ext === item.target);
  const settings = hasOptions(groupsFor(item.format, target));
  const busy = item.status === "working";
  const same = item.target && item.target === item.format?.ext;

  return (
    <li className={"row" + (item.status === "done" ? " done" : "")}>
      <div className="thumb" aria-hidden="true">
        {thumb ? <img src={thumb} alt="" width={44} height={44} /> : <span className="code">{item.format?.ext ?? (item.unsupported ? extensionLabel(item.file.name).slice(1) || "?" : "…")}</span>}
      </div>
      <div className="row-main">
        <span className="name">{item.file.name}</span>
        <span className="muted small">
          {item.result ? sizeChange(item.file.size, item.result.size) : [formatBytes(item.file.size), meta].filter(Boolean).join(" · ")}
        </span>
        {item.status === "error" && item.error && item.unsupported && (
          <span className="unsupported small" role="note">
            <strong>Not supported.</strong> {item.error}
          </span>
        )}
        {item.status === "error" && item.error && !item.unsupported && <span className="error-text small">{item.error}</span>}
      </div>
      <div className="row-controls">
        {item.status === "detecting" && <span className="muted small">Reading file</span>}
        {item.targets.length > 0 && !lockTarget && (
          <button className="button select" onClick={onPick} disabled={busy} aria-label={`Output format for ${item.file.name}: ${item.target ?? "not chosen"}`}>
            <span className="muted">{same ? "compress" : "to"}</span>
            <span className="code">{item.target ?? "choose"}</span>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 6l4 4 4-4" />
            </svg>
          </button>
        )}
        {settings && (
          <button className="icon-button" onClick={onSettings} disabled={busy} aria-label={`Settings for ${item.file.name}`} title="Settings">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2 4h7M12 4h2M2 12h2M7 12h7M9 2v4M4 10v4" />
            </svg>
          </button>
        )}
        {busy && <Progress upload={item.upload} label={false} />}
        {item.status === "done" && item.result && (
          <a className="button primary" href={item.result.url} download={item.result.fileName}>
            Download
          </a>
        )}
        <button className="icon-button" onClick={onRemove} disabled={busy} aria-label={`Remove ${item.file.name}`} title="Remove">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 3l10 10M13 3L3 13" />
          </svg>
        </button>
      </div>
    </li>
  );
}

function SettingsDialog({ item, count, onClose, onChange, onApplyAll }: { item: Item; count: number; onClose: () => void; onChange: (o: Options) => void; onApplyAll: () => void }) {
  const target = item.targets.find((t) => t.format.ext === item.target);
  const groups = groupsFor(item.format, target);
  const changed = Object.values(item.options).some((v) => v !== undefined && v !== false);
  return (
    <Modal open onClose={onClose} title={`Settings: ${item.format?.ext.toUpperCase()} to ${item.target?.toUpperCase()}`}>
      <p className="muted small">{item.file.name}</p>
      {target && (
        <p className="muted small">
          Route: {[target.plan.steps[0].from, ...target.plan.steps.map((s) => s.to)].join(" › ")} using {[...new Set(target.plan.steps.map((s) => s.converter))].join(", ")}
        </p>
      )}
      <OptionsFields id={`opt-${item.id}`} groups={groups} options={item.options} onChange={onChange} />
      <div className="modal-actions">
        {changed && (
          <button className="button quiet" onClick={() => onChange({})}>
            Reset
          </button>
        )}
        <span className="spacer" />
        {count > 1 && (
          <button className="button" onClick={onApplyAll}>
            Use for all files
          </button>
        )}
        <button className="button primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}
