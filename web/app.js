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

  function renderGarage(garage) {
    const section = document.querySelector("#profile-vehicles");
    const list = document.querySelector("#profile-vehicles-list");
    const count = document.querySelector("#profile-vehicles-count");
    if (!section || !list || !count) return;
    list.replaceChildren();
    count.textContent = String(garage.length);
    section.hidden = false;
    if (!garage.length) {
      const empty = document.createElement("p");
      empty.className = "profile-vehicle-empty";
      empty.textContent = "В гараже пока нет автомобилей.";
      list.append(empty);
      return;
    }
    for (const car of garage) {
      const item = document.createElement("article");
      item.className = "profile-vehicle";
      const title = document.createElement("b");
      title.textContent = car.model + (car.year ? " · " + car.year : "");
      const meta = document.createElement("span");
      meta.textContent = [car.plate, Number(car.mileage).toLocaleString("ru-RU") + " км", "Состояние " + car.condition + "%"].filter(Boolean).join(" · ");
      const price = document.createElement("small");
      price.textContent = "Покупка: " + money(car.buyPrice) + " · Рынок: " + money(car.marketPrice);
      const status = document.createElement("small");
      status.className = car.listed ? "is-listed" : "";
      status.textContent = car.listed ? "Выставлена на общем рынке" : "В гараже";
      item.append(title, meta, price, status);
      list.append(item);
    }
  }

  async function loadGarage() {
    const response = await fetch("/api/garage", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return;
    const body = await response.json();
    if (body.ok && Array.isArray(body.garage)) renderGarage(body.garage);
  }

  function showProfile(profile) {
    document.querySelector("#profile-name").textContent = profile.player.name;
    document.querySelector("#profile-level").textContent = "Уровень " + profile.player.level + " • " + profile.player.xp + " XP";
    document.querySelector("#profile-garage").textContent = profile.garageCount + " / " + profile.player.garageCapacity;
    document.querySelector("#profile-balance").textContent = money(profile.player.balance);
    document.querySelector("#profile-respect").textContent = profile.player.respect;
    profileState.textContent = "✓ ИГРОВОЙ ПРОФИЛЬ ПОДКЛЮЧЁН";
    profileState.classList.add("is-connected");
    challenge.hidden = true;
    loadGarage().catch(() => {});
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
        const botLink = challenge.querySelector("a");
        if (botLink && typeof body.botUsername === "string" && /^[A-Za-z0-9_]{5,32}$/.test(body.botUsername)) {
          botLink.href = "https://t.me/" + body.botUsername;
          botLink.textContent = "@" + body.botUsername;
        }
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
