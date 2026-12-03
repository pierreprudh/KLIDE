/** App owns the Git surface; conversation cards request a destination here. */
/** `pr` absent: the repository at `root` (a worker's worktree), with `file`'s
 *  change open when given. */
export type GitDestination = { root: string; pr?: number; file?: string; nonce: number };
let opener: ((destination: GitDestination) => void) | null = null;
export function registerGitOpener(next: typeof opener) { opener = next; }
export function openGitPr(root: string, pr: number) { opener?.({ root, pr, nonce: Date.now() }); }
export function openGitChange(root: string, file: string) { opener?.({ root, file, nonce: Date.now() }); }
export function openGitRepository(root: string) { opener?.({ root, nonce: Date.now() }); }
