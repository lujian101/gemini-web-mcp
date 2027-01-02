import { ipcRenderer } from "electron";

window.addEventListener("DOMContentLoaded", () => {
  const button = document.querySelector("button")!;
  const title = document.querySelector("strong")!;
  const hint = document.querySelector("small")!;
  const clock = document.querySelector("time")!;
  let expiresAt = 0;
  function tick() {
    const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    clock.textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
  }
  ipcRenderer.on("capsule:update", (_event, state) => {
    expiresAt = state.expiresAt;
    button.textContent = state.stop;
    title.textContent = state.title;
    hint.textContent = state.hint;
    tick();
  });
  setInterval(tick, 250);
  button.addEventListener("mouseenter", () => ipcRenderer.send("capsule:pointer", true));
  button.addEventListener("mouseleave", () => ipcRenderer.send("capsule:pointer", false));
  button.addEventListener("click", () => ipcRenderer.send("capsule:stop"));
});
