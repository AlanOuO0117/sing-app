// `npm run shortcuts`: "Sing App" shortcuts on the Desktop and in the Start menu. They start
// Electron on this folder with the app's icon and its taskbar identity (main.cjs sets the
// same AppUserModelId), so a pinned taskbar icon and the open window share one button.
// Run it again after moving the project folder.
const { app, shell } = require("electron");
const path = require("node:path");

const APP_DIR = path.resolve(__dirname, "..");

app.whenReady().then(() => {
  const link = {
    target: process.execPath,
    args: `"${APP_DIR}"`,
    cwd: APP_DIR,
    icon: path.join(__dirname, "assets", "app.ico"),
    iconIndex: 0,
    appUserModelId: "Sing App",
    description: "Sing App: pitch visualizer and live vocal effects",
  };
  const dirs = [app.getPath("desktop"), path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs")];
  for (const dir of dirs) {
    const file = path.join(dir, "Sing App.lnk");
    console.log(`${shell.writeShortcutLink(file, "create", link) ? "Created" : "Could not create"} ${file}`);
  }
  app.quit();
});
