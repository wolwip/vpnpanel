#!/bin/bash
set -e
set +x
umask 077
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'
ok()   { echo -e "${GREEN}✔${NC} $1"; }
info() { echo -e "${CYAN}ℹ${NC} $1"; }
warn() { echo -e "${YELLOW}⚠${NC} $1"; }
err()  { echo -e "${RED}✘${NC} $1"; exit 1; }
step() { echo -e "\n${BOLD}${BLUE}▶ $1${NC}"; }
apply_caddy() {
  if systemctl is-active --quiet caddy; then systemctl reload caddy
  else systemctl enable --now caddy
  fi
}
clear
echo -e "${BOLD}${CYAN}  ⚡ VPN Panel — Установщик${NC}"
echo -e "  https://github.com/wolwip/vpnpanel\n"
[ "$EUID" -ne 0 ] && err "Запустите от root: sudo bash install.sh"
step "Параметры установки"
INSTALL_DIR_DEFAULT="/opt/vpnpanel"
read -rp "  Папка установки [${INSTALL_DIR_DEFAULT}]: " INSTALL_DIR
INSTALL_DIR="${INSTALL_DIR:-$INSTALL_DIR_DEFAULT}"
read -rp "  Внутренний порт [3000]: " APP_PORT
APP_PORT="${APP_PORT:-3000}"
[[ "$APP_PORT" =~ ^[0-9]{1,5}$ ]] && (( 10#$APP_PORT >= 1 && 10#$APP_PORT <= 65535 )) ||
  err "Укажите порт от 1 до 65535"
if [ ! -s "$INSTALL_DIR/data/password.txt" ]; then
  while true; do
    IFS= read -rsp "  Пароль администратора: " ADMIN_PASSWORD; echo ""
    IFS= read -rsp "  Повторите пароль: " ADMIN_PASSWORD2; echo ""
    if [ "$ADMIN_PASSWORD" = "$ADMIN_PASSWORD2" ] && [ "${#ADMIN_PASSWORD}" -ge 15 ]; then break; fi
    warn "Пароли должны совпадать и содержать от 15 символов"
  done
  unset ADMIN_PASSWORD2
fi
echo -e "\n  ${CYAN}Telegram (Enter — пропустить)${NC}"
read -rsp "  TG_TOKEN: " TG_TOKEN; echo ""
if [ -n "$TG_TOKEN" ]; then
  read -rp "  TG_CHAT: " TG_CHAT
  [[ "$TG_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]+$ && "$TG_CHAT" =~ ^(-?[0-9]+|@[A-Za-z0-9_]+)$ ]] ||
    err "Проверьте формат токена и идентификатора чата"
fi
echo -e "\n  ${CYAN}HTTPS через Caddy${NC}"
read -rp "  Домен (Enter — пропустить): " DOMAIN
[[ -z "$DOMAIN" || "$DOMAIN" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$ ]] ||
  err "Укажите только доменное имя"
read -rp "  Интервал мониторинга в минутах [5]: " MONITOR_INTERVAL
MONITOR_INTERVAL="${MONITOR_INTERVAL:-5}"
[[ "$MONITOR_INTERVAL" =~ ^[1-9][0-9]{0,3}$ ]] || err "Укажите интервал в целых минутах"
read -rp "  Автобэкап данных каждую ночь? [Y/n]: " DO_BACKUP
DO_BACKUP="${DO_BACKUP:-Y}"
echo -e "\n${BOLD}  ── Параметры ──────────────────────────${NC}"
echo -e "  Папка:      ${INSTALL_DIR}"
echo -e "  Порт:       ${APP_PORT}"
echo -e "  Домен:      ${DOMAIN:-не указан}"
if [ -n "$TG_TOKEN" ]; then echo "  Telegram:   настроен"; else echo "  Telegram:   пропущен"; fi
echo -e "  Мониторинг: каждые ${MONITOR_INTERVAL} мин"
echo ""
read -rp "  Начать установку? [Y/n]: " CONFIRM
CONFIRM="${CONFIRM:-Y}"
[[ "$CONFIRM" =~ ^[Yy]$ ]] || { echo "Отменено."; exit 0; }
step "Системные пакеты"
apt-get update -qq && apt-get install -y -qq curl git ufw
ok "Установлены"
step "Docker"
if command -v docker &>/dev/null; then
  ok "Docker уже установлен: $(docker --version)"
else
  curl -fsSL https://get.docker.com | sh
  systemctl enable docker && systemctl start docker
  ok "Docker установлен"
fi
docker compose version &>/dev/null || err "Docker Compose не найден"
ok "Docker Compose: $(docker compose version --short)"
step "Загрузка VPN Panel"
if [ -d "$INSTALL_DIR/.git" ]; then
  info "Обновляем существующую установку..."
  cd "$INSTALL_DIR" && git pull --ff-only origin main
  ok "Обновлено"
else
  git clone https://github.com/wolwip/vpnpanel.git "$INSTALL_DIR"
  cd "$INSTALL_DIR"
  ok "Клонировано в ${INSTALL_DIR}"
fi
step "Конфигурация"
mkdir -p data
if [ -e .env ]; then
  info "Используем существующий .env"
  chmod 600 .env
else
  {
    printf 'APP_PORT=%s\nMONITOR_INTERVAL=%s\n' "$APP_PORT" "$MONITOR_INTERVAL"
    if [ -n "$TG_TOKEN" ]; then printf 'TG_TOKEN=%s\nTG_CHAT=%s\n' "$TG_TOKEN" "$TG_CHAT"; fi
  } > .env
fi
unset TG_TOKEN TG_CHAT
step "Сборка и запуск"
docker compose build vpnpanel
if [ ! -s data/password.txt ]; then
  printf '%s' "$ADMIN_PASSWORD" | docker compose run --rm --no-deps -T --entrypoint node \
    vpnpanel server.js --init-password
fi
unset ADMIN_PASSWORD
docker compose up -d --no-build vpnpanel
endpoint=$(docker compose port vpnpanel 3000)
APP_PORT="${endpoint##*:}"
ok "Контейнер запущен"
info "Ожидаем запуска..."
curl -fsS --noproxy '*' --retry 10 --retry-connrefused --retry-delay 1 --max-time 3 \
  "http://127.0.0.1:${APP_PORT}/api/auth/check" >/dev/null ||
  err "Сервис не ответил. Проверьте docker compose logs vpnpanel"
ok "Сервис отвечает"
if [ -n "$DOMAIN" ]; then
  step "Caddy + HTTPS"
  if ! command -v caddy &>/dev/null; then
    apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    apt-get update -qq && apt-get install -y -qq caddy
    ok "Caddy установлен"
  fi
  caddyfile=/etc/caddy/Caddyfile
  if [ -f "$caddyfile" ] && awk -v domain="$DOMAIN" '$1 == domain && $2 == "{" { found=1 } END { exit !found }' "$caddyfile"; then
    warn "Блок для $DOMAIN уже настроен. Проверьте его reverse_proxy"
  else
    candidate=$(mktemp /etc/caddy/Caddyfile.vpnpanel.XXXXXXXX)
    if [ -f "$caddyfile" ]; then cat "$caddyfile" > "$candidate"; fi
    cat >> "$candidate" << CEOF

${DOMAIN} {
    reverse_proxy 127.0.0.1:${APP_PORT}
}
CEOF
    if ! caddy validate --config "$candidate" --adapter caddyfile; then
      rm -f -- "$candidate"
      err "Caddy отклонил новый блок"
    fi
    previous=""
    if [ -f "$caddyfile" ]; then
      previous=$(mktemp /root/vpnpanel-caddy-before.XXXXXXXX)
      cat "$caddyfile" > "$previous"
      chown --reference="$caddyfile" "$candidate"
      chmod --reference="$caddyfile" "$candidate"
    else
      chmod 644 "$candidate"
    fi
    mv -- "$candidate" "$caddyfile"
    if ! apply_caddy; then
      if [ -n "$previous" ]; then cat "$previous" > "$caddyfile"; else rm -f -- "$caddyfile"; fi
      err "Caddy не применил конфигурацию"
    fi
    ok "Caddy настроен"
  fi
  if ufw status | grep -q '^Status: active'; then
    ufw allow 80/tcp
    ufw allow 443/tcp
  fi
fi
if [[ "$DO_BACKUP" =~ ^[Yy]$ ]]; then
  step "Автобэкап"
  command -v crontab &>/dev/null || apt-get install -y -qq cron
  mkdir -p /root/backups
  {
    printf '%s\n' '#!/bin/bash' 'set -e'
    printf 'bash %q /root/backups vpnpanel\n' "$INSTALL_DIR/backup.sh"
    printf '%s\n' 'find /root/backups -name "vpnpanel-*.tar.gz" -mtime +30 -delete'
  } > /root/backup-vpnpanel.sh
  chmod 700 /root/backup-vpnpanel.sh
  (crontab -l 2>/dev/null | grep -v backup-vpnpanel; \
   echo "0 3 * * * /root/backup-vpnpanel.sh >> /root/backups/backup.log 2>&1") | crontab -
  ok "Автобэкап: каждую ночь в 3:00 → /root/backups/"
fi
echo ""
echo -e "${BOLD}${GREEN}═══════════════════════════════════════${NC}"
echo -e "${BOLD}${GREEN}  ✔ VPN Panel установлена!${NC}"
echo -e "${BOLD}${GREEN}═══════════════════════════════════════${NC}"
echo ""
[ -n "$DOMAIN" ] && echo -e "  🌐 ${BOLD}https://${DOMAIN}${NC}" || echo -e "  🌐 ${BOLD}http://127.0.0.1:${APP_PORT}${NC}"
echo -e "  📁 Данные: ${INSTALL_DIR}/data/"
echo -e "  📋 Логи:   cd ${INSTALL_DIR} && docker compose logs -f"
echo -e "  🔄 Обновить: cd ${INSTALL_DIR} && git pull && docker compose up -d --build"
echo ""
