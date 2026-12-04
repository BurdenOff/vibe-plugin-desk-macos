/** Selector targets into the fake Mac of `fake-v3.ts`. */
import type { DeskSelectorTarget } from "@vibecontrols/plugin-sdk/desk";

const textEdit = (path: DeskSelectorTarget["path"]): DeskSelectorTarget => ({
  by: "selector",
  platform: "ax",
  app: "com.apple.TextEdit",
  window: { title: "notes.txt" },
  path,
});

export const SAVE = textEdit([{ role: "AXButton", name: "Save" }]);
export const MISSING = textEdit([{ role: "AXButton", name: "Nope" }]);
export const TEXT = textEdit([
  { role: "AXScrollArea" },
  { role: "AXTextArea", automationId: "First Text View" },
]);
export const BOLD = textEdit([{ role: "AXCheckBox", name: "Bold" }]);
export const STYLE = textEdit([{ role: "AXPopUpButton", name: "style" }]);
export const FOLDER = textEdit([{ role: "AXRow", className: "AXOutlineRow" }]);
export const PASSWORD = textEdit([{ role: "AXSecureTextField" }]);
export const KEYPAD_BUTTONS: DeskSelectorTarget = {
  by: "selector",
  platform: "ax",
  app: "Calculator",
  path: [{ role: "AXGroup" }, { role: "AXButton" }],
};
