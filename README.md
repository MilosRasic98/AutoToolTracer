# AutoToolTracer

![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-yellow.svg)
![Status](https://img.shields.io/badge/Status-Working-green)
![Platform](https://img.shields.io/badge/Platform-Web_browser-blue)
![Language-TypeScript](https://img.shields.io/badge/Language-TypeScript-blue)

Take a picture of your tools next to a coin, and get a 3D printable [Gridfinity](https://gridfinity.xyz) holder with a pocket in the exact shape of each tool!

<p align="center">
  <img src="pictures/drawer-messy.jpg" width="49%" alt="A messy tool drawer with everything thrown in">
  <img src="pictures/drawer-organized.jpg" width="49%" alt="A tool drawer organized with 3D printed Gridfinity holders made with this tool">
</p>

I wanted every tool on my electronics bench to have its own place in a drawer, like the foam inserts in a professional toolbox, but 3D printed and on the Gridfinity grid. Drawing the outline of every tool in CAD by hand takes forever, so I made this tool instead. You take a top-down photo of a tool with a coin next to it, the coin tells the software how big everything is, and the outline of the tool is traced automatically. After that you arrange your tools on the grid, tweak the pockets and export the files for your 3D printer. The picture on the left is one of my messy drawers, and the one on the right is a drawer I organized with this tool.

Everything runs in your web browser. There is no server and no account, and your photos never leave your computer.

**TRY IT ONLINE, NOTHING TO INSTALL - [CLICK HERE](https://milosrasic98.github.io/AutoToolTracer/)**

**OPEN MY TOOLBOX DRAWER AS AN EXAMPLE - [CLICK HERE](https://milosrasic98.github.io/AutoToolTracer/?example=1)**

This project was created for the [Element14 Presents](https://www.youtube.com/@Element14presents) YouTube channel. The links to the video and the blog on the element14 community will be added here once they are out.

I built this tool using Claude Fable 5.2. I described what I wanted, tested every version on my own tools and drawers, and Claude wrote the code.

Inside the app you will see the name "Gridfinity Tool Tool". That was the working name of the project, it is the same tool.

![The Workbench with my toolbox drawer: the layout on the left and the live 3D preview on the right](pictures/screenshot-workbench.png)

## What it can do

- Trace tools from a photo, using a coin (or any round object of known size) for scale
- Fix outlines with a brush or by dragging points, and measure anything in the photo in mm
- Arrange tools on a single holder, or fill a whole drawer that is split into pieces that fit your print bed
- Set the pocket depth and clearance, and add finger cutouts so the tools are easy to grab
- Add label spots, parts trays, racks for bits and drills, slots for flat things like SD cards, and regular open Gridfinity bins
- Save tools you have already scanned in a tool vault and reuse them in other projects
- Live 3D preview, with warnings for overlaps, thin walls and things that stick out of the bin
- Export to 3MF, STL and STEP, all pieces at once or only the ones you tick

## How to run it

The simplest way is the online version linked above.

To run it on your own computer you need [Node.js](https://nodejs.org) 22.12 or newer. Download this repository, open a terminal in its folder and run:

```sh
npm install
npm run dev -- --open
```

The first command is only needed the first time. The second one starts the app and opens it in your browser. I have been using it in Google Chrome on a desktop computer. Other modern browsers should work too, but I have not tested them.

## How to use it

1. **Add a photo.** Drop it on the window or click the **+** next to Photos. "Try the sample photo" loads an example so you can try everything without taking a photo.
2. **Check the coin.** The coin is found automatically. Pick which coin it is from the list, or type its diameter in mm. If the ring is on the wrong thing, use "Pick the coin in the photo".
3. **Check the outlines.** The tools are outlined automatically. If an outline is wrong, change the sensitivity and shadow settings, or paint the correction with the add and erase brushes.

![A photo of a tool with the traced outline and the coin that sets the scale](pictures/screenshot-photo.png)

4. **Open the Workbench.** Every tool shows up on the grid. Drag to move it, press `R` to rotate it, or let Auto-arrange do the work. New tools from other photos wait in the tray until you place them.
5. **Tune each tool.** Click a tool to set its pocket depth, add finger cutouts or edit its outline.
6. **Export.** Pick 3MF, STL or STEP. A drawer is split into pieces that fit your print bed, and you can export all of them or only the ones you tick. STEP downloads a 23 MB CAD kernel the first time you use it.

![The export window with the 8 pieces of my drawer](pictures/screenshot-export.png)

## Example project: my toolbox drawer

The project behind the organized drawer from the picture at the top is included as an example, so you can see what a real project looks like and play with it. It has 20 photos and 23 tools on a 20 x 10 drawer grid, split into 8 pieces of 5 x 5 units for a 220 mm print bed.

- Online: [open the example](https://milosrasic98.github.io/AutoToolTracer/?example=1). It is a 22 MB download, so give it a moment. Opened this way it is only a preview and nothing is saved in your browser.
- In the app: click **Project** and pick **Open the example drawer**. This adds it to your own projects as "Example: Toolbox Drawer 1", so you can change it and keep it.
- The project file itself is [public/samples/toolbox-drawer-1.gtt](public/samples/toolbox-drawer-1.gtt). You can also load it with "Import from file".

## Taking a good photo

This matters more than anything else. This is how I take mine: the tool and a coin on a plain sheet of paper, and the phone straight above it.

<p align="center">
  <img src="pictures/photo-setup.jpg" width="40%" alt="A pair of crimping pliers and a coin on a sheet of paper on my desk, ready to be photographed">
</p>

- Shoot **straight down**, with the phone parallel to the table.
- **Step back and zoom in** 2 to 3x instead of holding the phone close. Up close, anything that sits above the table looks bigger than it really is.
- Put the **coin on the same surface** as the tools, close to them and fully visible.
- Use a **plain, matte background** that contrasts with the tools, and soft, even light. Hard shadows are the main cause of bad outlines.
- Keep every tool fully inside the frame, not touching the edge of the photo or another tool.
- Use JPEG or PNG. HEIC photos (the iPhone default) need to be converted first.

These are some of the photos I used for my drawer. You can find them in the [pictures](pictures) folder, and you can drop them into the app if you want to try it with something other than the sample photo. The coin is a 10 RSD coin, which is 26 mm. On some of them the app will ask you to check the ring around the coin, or will pick up the dark edge of the desk mat as an extra object. That is normal with real photos: drag the ring onto the edge of the coin and click the extra outline to leave it out.

<p align="center">
  <img src="pictures/tool-photo-crimping-pliers.jpg" width="32%" alt="Crimping pliers next to a coin">
  <img src="pictures/tool-photo-flush-cutters.jpg" width="32%" alt="Flush cutters next to a coin">
  <img src="pictures/tool-photo-side-cutters.jpg" width="32%" alt="Side cutters next to a coin">
</p>
<p align="center">
  <img src="pictures/tool-photo-wire-stripper.jpg" width="42.6%" alt="A wire stripper next to a coin">
  <img src="pictures/tool-photo-crimping-tool.jpg" width="24%" alt="A crimping tool next to a coin">
</p>

## Getting the size right

The coin gives the scale of the table surface, but a thick tool is closer to the camera than the coin, so it comes out a bit too big. In the sample photo the pliers measure about 138 mm, while the tool is nominally 125 mm.

For a snug fit, measure the longest dimension of each tool with calipers and type it into **Size check** in the tool panel. Print a single holder as a fit test before printing a whole drawer.

## Your work is saved in your browser

Projects and the tool vault are saved automatically, but only in the browser you are using and only for that address. The online version and a copy running on your computer do not share projects, and clearing the browser data deletes them.

Use **Export to file** to save a project as a `.gtt` file (photos included), and export the vault as a `.gttvault` file. That is your backup, and also the way to move your work to another computer or browser.

## Printing

Print every piece with the base facing down. Nothing needs supports. The base follows the standard Gridfinity profile (42 mm grid, 7 mm height units) and fits standard Gridfinity baseplates.

## For developers

It is a static web app made with Vite, React and TypeScript. The image processing is done with OpenCV.js, the 3D models are built with manifold-3d, and the STEP files with OpenCascade. All three run as WebAssembly in the browser.

| Command           | What it does                                           |
| ----------------- | ------------------------------------------------------ |
| `npm run dev`     | Start the app with hot reload                          |
| `npm run build`   | Check the types and build the static site into `dist/` |
| `npm run preview` | Serve the built `dist/` folder                         |
| `npm test`        | Run all the tests                                      |

The built `dist/` folder works from any web server and any sub-path, but not when it is opened directly as a file. Every push to `main` builds the app and publishes it with GitHub Pages (see `.github/workflows/deploy.yml`).

## License

This project is open-source and released under the GPL-3.0 license. You can find the full text in the [LICENSE](LICENSE) file.

If you have any questions or comments, feel free to contact me!
