# ABI Lens

_A VS Code extension to help C++ developers inspect their Application Binary Interface (ABI) inline struct/class memory layouts, v-tables, and calling conventions at a glance._

## Features

- **Hover Inspection**  
  Hover over any user-defined `struct` or `class` to see its record layout: field offsets, sizes, alignment, padding.
  <img src="https://raw.githubusercontent.com/anon-28/extension-images/abi-lens/demo-video.gif" alt="Hover Inspection demo"/>

- **File Summary**  
  Run **“ABI Lens: Show File ABI”** to output layouts for all user-defined types in the active file into an output channel.
  <img src="https://raw.githubusercontent.com/anon-28/extension-images/abi-lens/demo-4.png" alt="Hover Inspection demo" width="250" height="250" />

- **Markdown Tooltips & Output**  
  ABI details are rendered as Markdown code blocks in both hover tooltips and the **ABI Lens** output channel.

## Usage

1. **Open the Command Palette**  
   Press `Ctrl+Shift+P` (Windows/Linux) or `Cmd+Shift+P` (macOS).

2. **Type `ABI Lens:`**  
   Then pick **“Show File ABI”** to generate a summary for all user-defined types in the current file.

3. **Hover in editor**  
   Open any C/C++ file (`.cpp`, `.h`, etc.) and hover over a user-defined `struct` or `class` name to see its inline ABI layout.

## Requirements

- **Clang/LLVM** with `clang++` on your `PATH`  
  - **Linux:**  
    ```bash
    sudo apt install clang llvm
    ```  
  - **macOS:**  
    ```bash
    brew install llvm
    export PATH="$(brew --prefix llvm)/bin:$PATH"
    ```  
  - **Windows:**  
    Install LLVM via the official installer or Chocolatey:  
    ```powershell
    choco install llvm
    ```

## Compile Flags Discovery

ABI Lens compiles each file syntax-only to dump its record layouts, so it needs
the right include paths and defines. It discovers these the same way `clangd`
does, so if your project already works with `clangd` it should work here with no
configuration.

For a given source file, flags are resolved in this order:

1. **Explicit `compile_commands.json` override** — if `abiLens.compileCommandsPath`
   is set and contains an entry for the file, it is used.
2. **CMake export** — while walking up from the file, if a `CMakeLists.txt` is
   found that enables `CMAKE_EXPORT_COMPILE_COMMANDS`, the generated
   `compile_commands.json` is used (looked up in the source directory, the CMake
   project directory, and its `build/` subdirectory).
3. **Automatic discovery** — walk up from the file's directory. At each level,
   look for `compile_commands.json` (in that directory and its `build/`
   subdirectory), then for `compile_flags.txt`. The first match wins.
4. **Explicit `compile_flags.txt` override** — if discovery finds nothing and
   `abiLens.compileFlagsPath` is set, it is used.
5. **Fallback flags** — if all of the above fail, `abiLens.fallbackFlags`
   (default `-std=c++17`) are used.

To generate a `compile_commands.json` with CMake:

```bash
cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON
```

The resolved flag source and working directory are printed in the **ABI Lens**
output channel when you run **Show File ABI**, which is handy for debugging.

## Extension Settings

This extension contributes the following settings:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `abiLens.compileCommandsPath` | string | `""` | Explicit path to a `compile_commands.json` file, or the directory containing it. Overrides automatic discovery. Relative paths resolve against the workspace folder. |
| `abiLens.compileFlagsPath` | string | `""` | Explicit path to a `compile_flags.txt` file, or the directory containing it. Used only when no compilation database applies to the file. Relative paths resolve against the workspace folder. |
| `abiLens.compilerPath` | string | `"clang++"` | Path to the `clang++` executable used to dump record layouts. |
| `abiLens.fallbackFlags` | array | `["-std=c++17"]` | Flags used when no compilation database or `compile_flags.txt` can be resolved. |

## Known Issues

- Only user-defined types in the active file are shown; hovering on library or standard types is ignored.  
- Very large files with many types may take a few seconds to process the layout dump.  
- Requires a successful syntax-only compile; files with errors will not produce layouts.
- User-defined types must actually be used in the code; otherwise, the compiler may optimize them away and no information will be available.

## Changelog

### 0.1.0

- Initial release  
  - Hover Inspection for user types  
  - **Show File ABI** summary command  
  - Custom type filtering  
  - Markdown-formatted tooltips and output channel

---

*Enjoy crystal-clear ABI insights!*  
