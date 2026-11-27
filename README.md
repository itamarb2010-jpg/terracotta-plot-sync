# Terracotta Plot Sync

Export an existing DiamondFire plot as editable Terracotta source files. This repo contains a Terracotta Client mod for Minecraft 26.3 with Fabric and a Windows decompiler.

1. Install the Terracotta Client JAR from this repo in your Fabric profile's `mods` folder, replacing the official Terracotta Client JAR.
2. Enter dev mode and run `/tcrescanplot`. Wait for **Plot scan complete!** before exporting.
3. Run `/tcsaveplot` and stand still until chat reports where it saved the `.txt` file.
4. Drag the saved file onto `terracotta-decompile.exe`. The decompiler creates a folder ending in `_tc` beside the export with one `.tc` file per template and a `plot_items.tcil` item library when needed.

## Credits and licenses

Terracotta Plot Sync is an unofficial project based on two BSD-3-Clause projects by Owlfroggy and contributors.

- The mod adapts [Terracotta Client](https://github.com/Owlfroggy/terracotta-client-mod) and adds the plot export command. [Copyright and license](mod/LICENSE).
- The Windows decompiler adapts the [Terracotta compiler](https://github.com/Owlfroggy/terracotta). [Copyright and license](decompiler/LICENSE).

If you redistribute the JAR or EXE, include the corresponding license file with it.
