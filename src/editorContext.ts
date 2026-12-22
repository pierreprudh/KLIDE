// What the editor tells the chat: the open file, the selected lines and the
// errors there. The editor publishes it, the composer shows it in one line,
// and a message carries it as an ordinary text attachment, so Kit and every
// connected CLI read it the same way.
//
// Free of Monaco, so the chat never pulls the editor core in.

import { useSyncExternalStore } from "react";
import type { AgentAttachment } from "./agent/types";

export type EditorSelection = { startLine: number; endLine: number; text: string };

export type EditorContext = {
  root: string | null;
  path: string;
  /** Unsaved edits: the file on disk is older than what is on screen. */
  dirty: boolean;
  /** Settings › Editor. Off, only ⌘L reaches the chat. */
  shared: boolean;
  selection: EditorSelection | null;
  /** Where the selection is on screen, for its flight into the chat. */
  place?: () => { left: number; top: number; width: number; height: number; fontSize: number } | null;
  /** Read when a message leaves, never on each keystroke. */
  read: () => { text: string; errors: { line: number; message: string }[] };
};

/** Marks an attachment as the editor's, for how it is drawn. */
export const EDITOR_MIME = "text/x-klide-editor";
/** What `@file` allows too. */
const TEXT_LIMIT = 12_000;
const MAX_ERRORS = 10;
/** Named to the chat, but their text leaves only by an explicit ⌘L. */
const SECRET_FILE = /(^|\/)(\.env[^/]*|\.npmrc|\.netrc|id_[a-z0-9]+|[^/]*\.(pem|key|p8|p12|pfx|jks|keystore)|[^/]*(credentials|secrets?|service[-_]account)[^/]*\.(json|ya?ml|toml))$/i;

let current: EditorContext | null = null;
/** What a chat may use of it: null when not shared or left out, and without a
 *  selection that was already sent, attached or dismissed. */
let shown: EditorContext | null = null;
/** The file the person left out, until another one opens or they select. */
let leftOut: string | null = null;
let spent: string | null = null;
let pinned: { root: string | null; attachment: AgentAttachment | null } | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

const selectionKey = (context: EditorContext | null) =>
  context?.selection ? `${placeOf(context.path, context.selection)}\n${context.selection.text}` : null;

function changed() {
  shown = !current?.shared || leftOut === current.path
    ? null
    : current.selection && spent === selectionKey(current) ? { ...current, selection: null } : current;
  listeners.forEach((listener) => listener());
}

export function setEditorContext(next: EditorContext | null) {
  const key = selectionKey(next);
  if (next?.path !== current?.path || next?.root !== current?.root || (key && key !== selectionKey(current))) leftOut = null;
  if (key !== spent) spent = null;
  current = next;
  changed();
}

/** Only the editor that published may clear: another may have taken over. */
export function clearEditorContext(own: EditorContext | null) {
  if (own && current === own) setEditorContext(null);
}

export function leaveOutEditorContext() {
  leftOut = current?.path ?? null;
  changed();
}

/** The selection has gone where it was going. The same lines count again once
 *  they are selected again. */
export function spendSelection() {
  spent = selectionKey(current);
  changed();
}

const shownIn = (root: string | null) => (shown && shown.root === root ? shown : null);

/** The editor's context for a chat working in `root`, or null. */
export function useEditorContext(root: string | null): EditorContext | null {
  const get = () => shownIn(root);
  return useSyncExternalStore(subscribe, get, get);
}

export function linesLabel({ startLine, endLine }: { startLine: number; endLine: number }): string {
  return startLine === endLine ? `line ${startLine}` : `lines ${startLine}–${endLine}`;
}

const placeOf = (path: string, { startLine, endLine }: EditorSelection) =>
  `${path}:${startLine}${endLine === startLine ? "" : `-${endLine}`}`;

const cut = (text: string) => (text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n…(truncated)` : text);

function selectionAttachment(context: EditorContext, selection: EditorSelection, explicit: boolean): AgentAttachment {
  const { startLine, endLine, text } = selection;
  const where = linesLabel(selection);
  const secret = !explicit && SECRET_FILE.test(context.path);
  const errors = context.read().errors.filter(({ line }) => line >= startLine && line <= endLine);
  return {
    path: placeOf(context.path, selection),
    mime: EDITOR_MIME,
    content: [
      `(Selected in the editor, ${where}${context.dirty ? ", with unsaved edits" : ""}. "This" or "here" most likely means these lines.)`,
      secret ? "(The text is not included: this file may hold secrets.)" : cut(text),
      ...errorLines(errors),
    ].join("\n"),
  };
}

function errorLines(errors: { line: number; message: string }[]): string[] {
  if (errors.length === 0) return [];
  const more = errors.length - MAX_ERRORS;
  return [
    ERRORS_HEAD,
    ...errors.slice(0, MAX_ERRORS).map(({ line, message }) => `line ${line}: ${message.split("\n")[0]}`),
    more > 0 ? `and ${more} more)` : ")",
  ];
}

function fileAttachment(context: EditorContext, canReadFiles: boolean): AgentAttachment {
  const { text, errors } = context.read();
  const secret = SECRET_FILE.test(context.path);
  // An agent reads the file itself; it cannot read unsaved edits, and a model
  // without tools cannot read anything.
  const include = !secret && (context.dirty || !canReadFiles);
  return {
    path: context.path,
    mime: EDITOR_MIME,
    content: [
      `(Open in the editor${context.dirty ? ", with unsaved edits: the file on disk is older" : ""}. It may or may not be what the message is about.)`,
      ...(include ? [cut(text)] : []),
      ...errorLines(errors),
    ].join("\n"),
  };
}

export const isEditorAttachment = (a: AgentAttachment) => a.mime === EDITOR_MIME;

/** `src/a.ts:12-18` as a file and its lines. */
export function editorPlace(path: string): { path: string; startLine?: number; endLine?: number } {
  const match = /^(.+):(\d+)(?:-(\d+))?$/.exec(path);
  if (!match) return { path };
  const startLine = Number(match[2]);
  return { path: match[1], startLine, endLine: match[3] ? Number(match[3]) : startLine };
}

/** The same place typed into a CLI's own prompt. Claude Code opens `@file#L…`
 *  itself; for the others a path and its lines is plain enough to act on. */
export function terminalReference(path: string, provider: string): string {
  const place = editorPlace(path);
  if (place.startLine === undefined || provider !== "claude-code") return `${path} `;
  const end = place.endLine === place.startLine ? "" : `-${place.endLine}`;
  return `@${place.path}#L${place.startLine}${end} `;
}

/** A staged attachment that already says what the editor would add. */
export function coversContext(a: AgentAttachment, context: EditorContext): boolean {
  if (!isEditorAttachment(a)) return false;
  return context.selection ? a.path === placeOf(context.path, context.selection) : editorPlace(a.path).path === context.path;
}

const ERRORS_HEAD = "(Errors the editor shows here:";

/** The first lines of a selection, for its card: outdented, blanks dropped. */
export function excerpt(text: string, max = 3): string {
  const lines = text.split("\n").filter((line) => line.trim()).slice(0, max);
  const indent = Math.min(...lines.map((line) => line.length - line.trimStart().length));
  return lines.map((line) => line.slice(indent)).join("\n");
}

/** The selected text back out of its attachment. Empty when history kept the
 *  attachment without its content. */
export function selectedText(a: AgentAttachment): string {
  const body = a.content.slice(a.content.indexOf("\n") + 1 || a.content.length);
  const errors = body.lastIndexOf(`\n${ERRORS_HEAD}`);
  return errors < 0 ? body : body.slice(0, errors);
}

/** What the next message carries from the editor. Nothing when it would repeat
 *  what is staged, or the note an earlier message already sent. */
export function editorAttachments(
  root: string | null,
  { staged, sent, canReadFiles }: { staged: readonly AgentAttachment[]; sent: readonly AgentAttachment[]; canReadFiles: boolean },
): AgentAttachment[] {
  const context = shownIn(root);
  if (!context || staged.some((a) => coversContext(a, context))) return [];
  if (context.selection) return [selectionAttachment(context, context.selection, false)];
  const attachment = fileAttachment(context, canReadFiles);
  // Selections sent in between do not make the note news again.
  const notes = sent.filter((a) => isEditorAttachment(a) && editorPlace(a.path).startLine === undefined);
  const last = notes[notes.length - 1];
  return last?.path === attachment.path && last.content === attachment.content ? [] : [attachment];
}

/** ⌘L: hand the selection to the chat for keeps, and move there. */
export function addSelectionToChat() {
  if (!current) return;
  leftOut = null;
  pinned = { root: current.root, attachment: current.selection && selectionAttachment(current, current.selection, true) };
  spendSelection();
}

export function usePinnedSelection() {
  return useSyncExternalStore(subscribe, () => pinned, () => pinned);
}

/** One chat takes it, once. */
export function takePinnedSelection(root: string | null) {
  if (!pinned || pinned.root !== root) return null;
  const taken = pinned;
  pinned = null;
  changed();
  return taken;
}
