(function () {
  const ambientLayer = document.getElementById("ambientLayer");
  const hugHeartsLayer = document.getElementById("hugHeartsLayer");
  const giftScreen = document.getElementById("giftScreen");
  const giftBox = document.getElementById("giftBox");
  const openGiftBtn = document.getElementById("openGiftBtn");
  const letterScreen = document.getElementById("letterScreen");
  const letterCard = document.querySelector(".letter-card");
  const sendHugBtn = document.getElementById("sendHugBtn");
  const hugMessage = document.getElementById("hugMessage");

  const HEART_COLORS = ["#f1a4b5", "#e5889e", "#f6c1cd", "#d9738b", "#f4b2c2"];
  const HUG_TEXT = "sending you the biggest hug from mahdi \uD83E\uDEC2";
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function randomBetween(min, max) {
    return Math.random() * (max - min) + min;
  }

  function createAmbientHearts() {
    if (!ambientLayer || prefersReducedMotion) return;

    const count = window.innerWidth < 520 ? 9 : 14;
    for (let i = 0; i < count; i += 1) {
      const heart = document.createElement("span");
      heart.className = "ambient-heart";
      heart.textContent = "♥";

      const size = randomBetween(11, 20);
      const left = randomBetween(4, 96);
      const duration = randomBetween(11, 18);
      const delay = randomBetween(-16, 0);
      const opacity = randomBetween(0.18, 0.42);
      const driftX = randomBetween(-28, 28);
      const driftRot = randomBetween(-20, 20);

      heart.style.left = `${left}%`;
      heart.style.fontSize = `${size}px`;
      heart.style.color = HEART_COLORS[i % HEART_COLORS.length];
      heart.style.animationDuration = `${duration}s`;
      heart.style.animationDelay = `${delay}s`;
      heart.style.setProperty("--heart-opacity", opacity.toFixed(2));
      heart.style.setProperty("--drift-x", `${driftX.toFixed(1)}px`);
      heart.style.setProperty("--drift-rot", `${driftRot.toFixed(1)}deg`);

      ambientLayer.appendChild(heart);
    }
  }

  function spawnHeartBurst(originX, originY, count, spreadX, riseY) {
    if (!hugHeartsLayer || prefersReducedMotion) return;

    for (let i = 0; i < count; i += 1) {
      const heart = document.createElement("span");
      heart.className = "burst-heart";
      heart.textContent = i % 5 === 0 ? "♡" : "♥";

      const size = randomBetween(14, 24);
      const startOffsetX = randomBetween(-spreadX * 0.45, spreadX * 0.45);
      const startOffsetY = randomBetween(-14, 14);
      const tx = randomBetween(-spreadX, spreadX);
      const ty = -randomBetween(riseY * 0.6, riseY);
      const rot = randomBetween(-28, 28);
      const scale = randomBetween(0.85, 1.35);
      const duration = randomBetween(1.8, 2.9);
      const delay = randomBetween(0, 0.35);

      heart.style.left = `${originX + startOffsetX}px`;
      heart.style.top = `${originY + startOffsetY}px`;
      heart.style.fontSize = `${size}px`;
      heart.style.color = HEART_COLORS[i % HEART_COLORS.length];
      heart.style.setProperty("--tx", `${tx.toFixed(1)}px`);
      heart.style.setProperty("--ty", `${ty.toFixed(1)}px`);
      heart.style.setProperty("--rot", `${rot.toFixed(1)}deg`);
      heart.style.setProperty("--sc", scale.toFixed(2));
      heart.style.setProperty("--dur", `${duration.toFixed(2)}s`);
      heart.style.animationDelay = `${delay.toFixed(2)}s`;

      hugHeartsLayer.appendChild(heart);

      window.setTimeout(() => {
        heart.remove();
      }, (duration + delay + 0.1) * 1000);
    }
  }

  let hasOpened = false;

  function handleOpenGift() {
    if (hasOpened) return;
    hasOpened = true;
    openGiftBtn.disabled = true;

    giftBox.classList.add("is-opening");

    const boxRect = giftBox.getBoundingClientRect();
    spawnHeartBurst(
      boxRect.left + boxRect.width / 2,
      boxRect.top + boxRect.height * 0.4,
      14,
      120,
      200
    );

    const openDelay = prefersReducedMotion ? 120 : 880;
    const switchDelay = prefersReducedMotion ? 160 : 520;

    window.setTimeout(() => {
      giftScreen.classList.add("is-leaving");

      window.setTimeout(() => {
        giftScreen.classList.add("is-hidden");
        letterScreen.classList.add("is-visible");
        letterScreen.setAttribute("aria-hidden", "false");
        window.scrollTo({ top: 0, behavior: "smooth" });
      }, switchDelay);
    }, openDelay);
  }

  let hugTimeoutId = null;

  function handleSendHug() {
    const btnRect = sendHugBtn.getBoundingClientRect();
    spawnHeartBurst(
      btnRect.left + btnRect.width / 2,
      btnRect.top + btnRect.height * 0.35,
      22,
      150,
      260
    );

    if (hugMessage.textContent !== HUG_TEXT) {
      hugMessage.textContent = HUG_TEXT;
    }
    hugMessage.classList.add("is-shown");

    if (letterCard) {
      letterCard.classList.remove("is-hugged");
      void letterCard.offsetWidth;
      letterCard.classList.add("is-hugged");

      if (hugTimeoutId) {
        window.clearTimeout(hugTimeoutId);
      }
      hugTimeoutId = window.setTimeout(() => {
        letterCard.classList.remove("is-hugged");
      }, 2200);
    }
  }

  createAmbientHearts();
  openGiftBtn.addEventListener("click", handleOpenGift);
  sendHugBtn.addEventListener("click", handleSendHug);
})();
