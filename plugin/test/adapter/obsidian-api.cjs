// Obsidian's npm package supplies types only. The tests exercise its adapter
// boundary with ordinary files or an in-memory phone filesystem.
exports.FileSystemAdapter=class FileSystemAdapter {};
exports.MarkdownView=class MarkdownView {};
exports.Platform={isDesktopApp:true};
exports.editorInfoField=require('@codemirror/state').StateField.define({create:()=>null,update:v=>v});
