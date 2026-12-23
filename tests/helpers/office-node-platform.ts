// Unit tests that import format-engine sources bypass the Node package entry.
// Install the same Node facilities explicitly; portable/bare-realm tests still
// install their own facilities in their isolated runtime.
import '../../packages/office/src/node-platform.js';
import '../../packages/document/src/node-resources.js';
