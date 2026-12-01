(() => {
  const toggle = document.querySelector(".menu-toggle");
  const nav = document.querySelector("#primary-nav");
  if (!toggle || !nav) return;

  const closeMenu = () => {
    nav.classList.remove("is-open");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "Открыть меню");
  };

  toggle.addEventListener("click", () => {
    const isOpen = toggle.getAttribute("aria-expanded") === "true";
    nav.classList.toggle("is-open", !isOpen);
    toggle.setAttribute("aria-expanded", String(!isOpen));
    toggle.setAttribute("aria-label", isOpen ? "Открыть меню" : "Закрыть меню");
  });

  nav.querySelectorAll("a").forEach((link) => {
    link.addEventListener("click", closeMenu);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeMenu();
      toggle.focus();
    }
  });
})();


(() => {
  const loginButton = document.querySelector("#account-login");
  const status = document.querySelector("#account-status");
  const challenge = document.querySelector("#account-challenge");
  const challengeCode = document.querySelector("#account-link-code");
  const profileState = document.querySelector("#profile-state");
  if (!loginButton || !status || !profileState) return;

  const money = (value) => new Intl.NumberFormat("ru-RU").format(value) + " ₽";
  const setStatus = (message) => { status.textContent = message; };

  function showProfile(profile) {
    document.querySelector("#profile-name").textContent = profile.player.name;
    document.querySelector("#profile-level").textContent = "Уровень " + profile.player.level + " • " + profile.player.xp + " XP";
    document.querySelector("#profile-garage").textContent = profile.garageCount + " / " + profile.player.garageCapacity;
    document.querySelector("#profile-balance").textContent = money(profile.player.balance);
    document.querySelector("#profile-respect").textContent = profile.player.respect;
    profileState.textContent = "✓ ИГРОВОЙ ПРОФИЛЬ ПОДКЛЮЧЁН";
    profileState.classList.add("is-connected");
    challenge.hidden = true;
  }

  async function loadProfile() {
    const response = await fetch("/api/me", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return false;
    const body = await response.json();
    if (!body.ok || !body.profile) return false;
    showProfile(body.profile);
    setStatus("Ты вошёл в существующий игровой профиль.");
    loginButton.textContent = "ОБНОВИТЬ ПРОФИЛЬ ↻";
    return true;
  }

  async function login() {
    const telegram = window.Telegram && window.Telegram.WebApp;
    if (!telegram || !telegram.initData) {
      setStatus("Открой сайт через кнопку «Сайт AUTOFLIP» в личном чате с ботом.");
      return;
    }
    telegram.ready();
    if (typeof telegram.expand === "function") telegram.expand();
    loginButton.disabled = true;
    setStatus("Проверяем подпись Telegram…");
    challenge.hidden = true;
    try {
      const response = await fetch("/api/auth/telegram", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: telegram.initData })
      });
      const body = await response.json();
      if (!response.ok) {
        setStatus(body.error === "RATE_LIMITED" ? "Слишком часто. Подожди минуту и попробуй снова." : "Не удалось подтвердить Telegram. Закрой Mini App и открой его заново.");
        return;
      }
      if (!body.linked) {
        challengeCode.textContent = body.challenge.code;
        challenge.hidden = false;
        profileState.textContent = "◈ ТРЕБУЕТСЯ ПРИВЯЗКА";
        setStatus("Сначала подтверди владение игровым аккаунтом через бота.");
        return;
      }
      if (await loadProfile()) return;
      setStatus("Вход подтверждён, но игровой профиль пока не найден. Обратись к администратору AUTOFLIP.");
    } catch {
      setStatus("Не удалось связаться с сервером AUTOFLIP. Попробуй позже.");
    } finally {
      loginButton.disabled = false;
    }
  }

  loginButton.addEventListener("click", login);
  loadProfile().catch(() => {});
})();
