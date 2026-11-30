import * as primitives from "./primitives.jsx";
import * as ai from "./ai.jsx";
import * as genui from "./genui.jsx";
import * as shell from "./shell.jsx";

const { cx, useControllable, ...components } = primitives;
window.AgOS = Object.assign(window.AgOS || {}, components, ai, genui, shell);
