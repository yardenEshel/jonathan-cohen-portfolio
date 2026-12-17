// Fills About / Contact / footer from the admin-editable settings (GET /api/site).
// Everything from the server goes in through textContent / attributes, never as HTML.
(() => {
  const PHOTO_WIDTHS_MAX = 1600;
  const getJSON = (url) => fetch(url).then((r) => (r.ok ? r.json() : Promise.reject(new Error(url))));

  function safeUrl(value) {
    try {
      const u = new URL(value);
      return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
    } catch {
      return null;
    }
  }

  function fillText(site) {
    document.querySelectorAll('[data-site="about_text"]').forEach((el) => {
      const paragraphs = (site.about_text || "").split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean);
      el.replaceChildren(...paragraphs.map((t) => Object.assign(document.createElement("p"), { textContent: t, className: "mb-4" })));
    });
    const email = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(site.contact_email || "") ? site.contact_email : null;
    document.querySelectorAll('[data-site="contact_email"]').forEach((a) => {
      if (!email) return;
      a.href = `mailto:${email}`;
      a.textContent = email;
      a.hidden = false;
    });
    document.querySelectorAll('[data-site-empty="contact_email"]').forEach((el) => (el.hidden = !!email));
    document.querySelectorAll("[data-site-link]").forEach((a) => {
      const url = safeUrl(site[a.dataset.siteLink] || "");
      a.hidden = !url;
      if (url) a.href = url;
    });
  }

  function picture(el, item) {
    const { base, widths } = item.photo;
    const ws = widths.filter((w) => w <= PHOTO_WIDTHS_MAX);
    const use = ws.length ? ws : [widths[0]];
    const srcset = (ext) => use.map((w) => `/${base}/${w}.${ext} ${w}w`).join(", ");
    const sizes = "(min-width: 768px) 40vw, 90vw";
    const source = (type, ext) => Object.assign(document.createElement("source"), { type, srcset: srcset(ext), sizes });
    const img = Object.assign(document.createElement("img"), {
      src: `/${base}/${use[use.length - 1]}.jpg`, alt: item.title || "Photo by Jonathan Cohen",
      loading: "lazy", decoding: "async", className: "w-full aspect-square object-cover h-auto",
    });
    el.style.background = item.color || "";
    el.replaceChildren(source("image/avif", "avif"), source("image/webp", "webp"), img);
    document.querySelectorAll(`[data-site-photo-frame="${el.dataset.sitePhoto}"]`).forEach((f) => (f.hidden = false));
  }

  async function fillPhotos(site) {
    const slots = document.querySelectorAll("[data-site-photo]");
    if (!slots.length) return;
    const photos = (await getJSON("/api/media")).items.filter((i) => i.type === "photo");
    slots.forEach((el) => {
      const item = el.dataset.sitePhoto === "about" ? photos.find((p) => p.id === site.about_photo) : photos[0];
      if (item) picture(el, item);
    });
  }

  getJSON("/api/site")
    .then((site) => { fillText(site); return fillPhotos(site); })
    .catch(() => { /* settings unavailable: pages keep their empty slots */ });
})();
