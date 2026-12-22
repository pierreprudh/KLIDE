import { expect, it } from "vitest";
import { labelService, setLabelRoot } from "./labels";

const label = (path: string) => labelService.getUriLabel({ scheme: "file", path, fsPath: path });

it("names a file from the open folder, and one outside it in full", () => {
  setLabelRoot("/code/shop/");
  expect(label("/code/shop/src")).toBe("src");
  expect(label("/code/shop")).toBe("");
  expect(label("/code/shop-old/src")).toBe("/code/shop-old/src");
  setLabelRoot(null);
  expect(label("/code/shop/src")).toBe("/code/shop/src");
});
