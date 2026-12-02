(() => {
  const languageKey = "preferredLanguage";
  const menuToggle = document.querySelector(".v4-menu-toggle");
  const menu = document.querySelector(".v4-menu");
  const applyLanguage = (language) => {
    const active = language === "es" ? "es" : "en";
    document.documentElement.lang = active;
    document.querySelectorAll("[data-v4-en]").forEach((element) => {
      element.innerHTML = element.getAttribute(`data-v4-${active}`) || "";
    });
    document.querySelectorAll("[data-v4-language]").forEach((button) => button.classList.toggle("active", button.dataset.v4Language === active));
    localStorage.setItem(languageKey, active);
  };
  applyLanguage(localStorage.getItem(languageKey));
  document.querySelectorAll("[data-v4-language]").forEach((button) => button.addEventListener("click", () => applyLanguage(button.dataset.v4Language)));
  menuToggle?.addEventListener("click", () => {
    const isOpen = menu?.classList.toggle("open");
    menuToggle.setAttribute("aria-expanded", String(Boolean(isOpen)));
  });
  menu?.querySelectorAll("a").forEach((link) => link.addEventListener("click", () => menu.classList.remove("open")));

  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const heroArt = document.querySelector(".v4-hero-art");
  if (!prefersReducedMotion && heroArt) {
    heroArt.addEventListener("pointermove", (event) => {
      const bounds = heroArt.getBoundingClientRect();
      const x = (event.clientX - bounds.left) / bounds.width - 0.5;
      const y = (event.clientY - bounds.top) / bounds.height - 0.5;
      heroArt.style.setProperty("--v4-rotate-x", `${-y * 5}deg`);
      heroArt.style.setProperty("--v4-rotate-y", `${x * 7}deg`);
    });
    heroArt.addEventListener("pointerleave", () => {
      heroArt.style.setProperty("--v4-rotate-x", "0deg");
      heroArt.style.setProperty("--v4-rotate-y", "0deg");
    });
  }
  if (!prefersReducedMotion && window.matchMedia("(pointer: fine)").matches) {
    document.querySelectorAll(".v4-cinematic-card").forEach((card) => {
      card.addEventListener("pointermove", (event) => {
        const bounds = card.getBoundingClientRect();
        const x = (event.clientX - bounds.left) / bounds.width - 0.5;
        const y = (event.clientY - bounds.top) / bounds.height - 0.5;
        card.style.setProperty("--v4-card-x", `${x * 4}deg`);
        card.style.setProperty("--v4-card-y", `${-y * 4}deg`);
      });
      card.addEventListener("pointerleave", () => {
        card.style.setProperty("--v4-card-x", "0deg");
        card.style.setProperty("--v4-card-y", "0deg");
      });
    });
  }
  if (!prefersReducedMotion && "IntersectionObserver" in window) {
    document.querySelectorAll(".v4-product-card, .v4-steps article, .v4-quote").forEach((element) => element.classList.add("v4-reveal"));
    const observer = new IntersectionObserver((entries) => entries.forEach((entry) => {
      if (entry.isIntersecting) { entry.target.classList.add("v4-revealed"); observer.unobserve(entry.target); }
    }), { threshold: 0.12 });
    document.querySelectorAll(".v4-reveal").forEach((element) => observer.observe(element));
  }
})();
