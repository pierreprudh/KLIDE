// The size of the whole interface (`set_app_zoom` in lib.rs).

import { invoke } from "@tauri-apps/api/core";

/** 1 is full size. Rust keeps it between 0.5 and 2. */
export function setAppZoom(factor: number): Promise<void> {
  return invoke<void>("set_app_zoom", { factor });
}
