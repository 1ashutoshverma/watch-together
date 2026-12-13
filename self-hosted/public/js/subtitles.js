// CC button and menu: each viewer turns subtitles on/off and picks the language for themselves.
// The choice is remembered, so the next video opens in the same language.
const KEY = "wt-subtitles"; // "off" | "lang:<code>" | "label:<label>"

export function createSubtitles({ player, btn, menu }) {
  let tracks = [];
  let current = -1;
  let lastOn = 0; // what C / one tap brings back

  function remember(i) {
    const t = tracks[i];
    try {
      localStorage.setItem(KEY, !t ? "off" : t.lang ? `lang:${t.lang}` : `label:${t.label}`);
    } catch {}
  }
  function preferred() {
    let pref = null;
    try {
      pref = localStorage.getItem(KEY);
    } catch {}
    if (pref === "off") return -1;
    if (pref && pref.startsWith("lang:")) {
      const lang = pref.slice(5);
      const i = tracks.findIndex((t) => t.lang === lang);
      if (i >= 0) return i;
      const base = lang.split("-")[0];
      const j = tracks.findIndex((t) => t.lang && t.lang.split("-")[0] === base);
      if (j >= 0) return j;
    }
    if (pref && pref.startsWith("label:")) {
      const i = tracks.findIndex((t) => t.label === pref.slice(6));
      if (i >= 0) return i;
    }
    // Nothing chosen yet: follow the file's own default subtitle, if it marks one.
    return pref ? -1 : tracks.findIndex((t) => t.isDefault);
  }

  function select(i, save = true) {
    current = i >= 0 && i < tracks.length ? i : -1;
    if (current >= 0) lastOn = current;
    player.showSubtitle(current);
    btn.classList.toggle("on", current >= 0);
    btn.setAttribute("aria-pressed", String(current >= 0));
    if (save) remember(current);
    if (!menu.hidden) render();
  }

  function render() {
    menu.innerHTML = `<small>Subtitles</small>`;
    const add = (label, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitemradio");
      b.setAttribute("aria-checked", String(i === current));
      b.className = i === current ? "on" : "";
      b.textContent = label;
      b.addEventListener("click", () => {
        select(i);
        close();
      });
      menu.appendChild(b);
    };
    add("Off", -1);
    tracks.forEach((t, i) => add(t.label, i));
  }
  function open() {
    render();
    menu.hidden = false;
  }
  function close() {
    menu.hidden = true;
    menu.innerHTML = "";
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    menu.hidden ? open() : close();
  });
  document.addEventListener("click", (e) => !menu.hidden && !menu.contains(e.target) && close());
  document.addEventListener("keydown", (e) => e.key === "Escape" && !menu.hidden && close());

  player.onTracks((list) => {
    tracks = list;
    lastOn = 0;
    btn.hidden = !tracks.length;
    close();
    // Tracks are added just before the video source; wait a tick so textTracks exist.
    setTimeout(() => select(tracks.length ? preferred() : -1, false), 0);
  });

  return {
    // C key: off ↔ last language used.
    toggle() {
      if (!tracks.length) return;
      select(current >= 0 ? -1 : lastOn);
    },
  };
}
