import { isBuiltinProviderId } from "./agent/providerCatalog";
import type { ProviderId } from "./agent/types";
import { pathBelongsToProject } from "./projectPaths";

export type Space = {
  id: string;
  name: string;
  github: string;
  email: string;
  author?: string;
  folders: string[];
  lastRoot?: string;
  provider?: ProviderId;
  model?: string;
  // Reference to a saved CLI snapshot. Credentials stay with the native store.
  account?: string;
};

const STORE = "klide.spaces";
const ACTIVE = "klide.activeSpace";

export function loadSpaces(): Space[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(s => s && typeof s.id === "string" && typeof s.name === "string")
      .map(s => ({
        id: s.id, name: s.name,
        github: typeof s.github === "string" ? s.github : "",
        email: typeof s.email === "string" ? s.email : "",
        author: typeof s.author === "string" ? s.author : undefined,
        folders: Array.isArray(s.folders) ? s.folders.filter((f: unknown) => typeof f === "string" && f) : [],
        lastRoot: typeof s.lastRoot === "string" ? s.lastRoot : undefined,
        provider: typeof s.provider === "string" && isBuiltinProviderId(s.provider) ? s.provider : undefined,
        model: typeof s.model === "string" ? s.model : undefined,
        account: typeof s.account === "string" ? s.account : undefined,
      }));
  } catch { return []; }
}

export function activeSpace(): Space | undefined {
  try {
    const id = localStorage.getItem(ACTIVE);
    return loadSpaces().find(s => s.id === id);
  } catch { return undefined; }
}

export function withProject(space: Space, root: string): Space {
  return { ...space, lastRoot: root, folders: [root, ...space.folders.filter(p => p !== root)] };
}

export function saveSpace(space: Space, existing = loadSpaces()) {
  const next = existing.some(s => s.id === space.id)
    ? existing.map(s => s.id === space.id ? space : s) : [...existing, space];
  localStorage.setItem(STORE, JSON.stringify(next));
  localStorage.setItem(ACTIVE, space.id);
}

export function rememberSpaceProject(root: string) {
  const space = activeSpace();
  if (!space || space.lastRoot === root) return;
  saveSpace(withProject(space, root));
}

export function spaceAuthor(root: string | null) {
  const space = activeSpace();
  if (!root || !space?.author || !space.email || !space.folders.some(folder => pathBelongsToProject(root, folder))) return null;
  return { name: space.author, email: space.email };
}
