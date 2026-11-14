# Code Block Studio 1.8.4

14 November 2026. This release adds optional Markdown editor support to the published 1.7.5 feature set. It includes the fixes refined during local testing of 1.8.0–1.8.4, with no additional runtime changes during release preparation.

## Markdown, with cards when you want them

- Optional rendered code cards in the CodeMirror 6 Markdown editor, with the existing highlighting, local fonts, Copy, Wrap, formatting preview and retro controls.
- Edit source for one block, double-click a code line to edit there, or use the editor toolbar/Tools command to toggle all source. Both Markdown fence markers stay visible while editing.
- A fixed source bar keeps Format and View code card available through long blocks. View code card or Escape returns to rendering at the reading position, including at the end of a note. Search and selections reveal source as needed.
- Format directly from source, including with cards disabled, through the source bar or the assignable Format current code block command. Preview, Cancel, both Copy choices, single-block Apply and native Undo follow the existing workflow.
- Remember the visible code line when switching between Markdown and Rich Text. Markdown also remembers card/source mode and the source caret for the same unchanged block during the app session.
- Optional source line numbers count code lines within each block. The source-bar checkbox and Code Block Studio setting share a preference saved across restarts. Card numbers remain independent; no numbers enter note text or copied code.

## Getting started

Install the update and check **1.8.4** in Joplin's Plugins settings after restarting. Enable **Render code blocks in the Markdown editor** under **Tools → Options → Code Block Studio** to try cards. Editor cards and source line numbers both default to off, preserving the ordinary source workflow for existing users.

See the [short Markdown editor guide](MARKDOWN-EDITOR.md), [full README](../README.md) and [77-example note](../examples/code-block-studio.md).

## Compatibility and validation

The plugin name, ID and existing preferences are retained. Rich Text and Markdown preview retain their existing behaviour. Display toggles leave notes and Undo history untouched; formatting still requires reviewing and applying a preview. Fonts, highlighting and formatters remain bundled locally, and snippets are never executed.

The feature build passed **135 automated checks**, type checking and a clean build. Native Joplin Desktop 3.7.22/Linux checks covered long-block scrolling in both directions between editors, source-mode/caret restoration, saved source numbers, formatting preview/Copy/Cancel/Apply and native Undo.

Requires **Joplin Desktop 3.7.22 or later**. Optional cards require CodeMirror 6; the legacy editor retains its source view. Windows/macOS and custom editor-plugin combinations remain unverified; mobile is unsupported. Unclosed, diagram and oversized blocks remain source. Reading-position memory lasts for the app session and requires an unchanged block.
