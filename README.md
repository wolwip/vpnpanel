# ⚡ VPN Panel

Self-hosted панель учёта VPN-инфраструктуры: серверы, домены, сертификаты, провайдеры, платежи, мониторинг.

**Стек:** Node.js 22.13+ + встроенная SQLite + vanilla JS. Для сборки образа не требуется установка npm-зависимостей.

---

## 🚀 Быстрая установка (одна команда)

    bash <(curl -fsSL https://raw.githubusercontent.com/wolwip/vpnpanel/main/install.sh)

Скрипт в интерактивном режиме спросит:
- Папку установки и порт
- Пароль администратора
- Токен Telegram-бота для уведомлений (опционально)
- Домен для HTTPS через Caddy + Let's Encrypt (опционально)
- Интервал мониторинга серверов
- Настроить ли автобэкап данных

**Требования:** Ubuntu 22.04 / 24.04, root-доступ. Docker устанавливается автоматически.

---

## 📦 Ручная установка

    git clone https://github.com/wolwip/vpnpanel.git /opt/vpnpanel
    cd /opt/vpnpanel
    docker compose build vpnpanel
    IFS= read -rsp 'Пароль администратора (от 15 символов): ' vpnpanel_password; printf '\n'
    printf '%s' "$vpnpanel_password" | docker compose run --rm --no-deps -T --entrypoint node vpnpanel server.js --init-password
    unset vpnpanel_password
    docker compose up -d --no-build

Для параметров развёртывания можно создать .env с правами 600. Панель публикует порт только на 127.0.0.1.
Для доступа с другого компьютера используйте HTTPS через обратный прокси или SSH-туннель.

---

## ⚙️ Переменные окружения

| Переменная | По умолчанию | Описание |
|---|---|---|
| `APP_PORT` | `3000` | Порт на хосте Docker |
| `DATA_DIR` | `/app/data` | Путь к данным |
| `MONITOR_INTERVAL` | `10` | Интервал мониторинга в Compose (минуты) |
| `MONITOR_TIMEOUT` | `3000` | Таймаут TCP-проверки (мс) |
| `TG_TOKEN` | — | Токен Telegram-бота |
| `TG_CHAT` | — | Chat ID для уведомлений |

Пароль инициализируется через стандартный ввод. Файл `data/password.txt` хранит хэш.
Смена пароля через настройки завершает все ранее открытые сеансы.

---

## 📋 Типы активов

| Тип | Описание |
|---|---|
| `server` | VPS/выделенный сервер. TCP-мониторинг доступности |
| `domain` | Доменное имя. Контроль срока истечения |
| `cert` | SSL-сертификат. Контроль срока истечения |
| `vpn` | VPN-сервис/протокол (VLESS, Hysteria2, ...) |
| `other` | Всё остальное |

---

## 💳 Платежи

- Валюты: **USDT, USD, EUR, RUB**
- Автосдвиг даты истечения при добавлении платежа (+1/3/6 мес, +1/2 года)
- Экспорт в CSV (активы и платежи)
- Статистика расходов по валютам на дашборде

---

## 🔔 Уведомления Telegram

Бот отправляет уведомления:
- 🔴 Сервер недоступен (up → down)
- ✅ Сервер восстановился (down → up)
- 🟡🟠🔴 Истечение срока за 30 / 7 / 3 дня

Получение токена: @BotFather → /newbot  
Получение chat_id: написать боту /start, затем открыть:  
https://api.telegram.org/bot<TOKEN>/getUpdates

---

## 🔒 HTTPS через Caddy

Установите Caddy и создайте /etc/caddy/Caddyfile:

    panel.example.com {
        reverse_proxy localhost:3000
    }

Затем:

    systemctl restart caddy

Caddy автоматически получит Let's Encrypt сертификат.

---

## 💾 Бэкап и восстановление

Команда создаёт согласованный снимок работающей базы и проверяет его перед сохранением:

    bash /opt/vpnpanel/backup.sh /root/backups vpnpanel

Восстановление на новом сервере:

    git clone https://github.com/wolwip/vpnpanel.git /opt/vpnpanel
    tar -xzf /путь/к/резервной-копии.tar.gz -C /opt/vpnpanel
    cd /opt/vpnpanel && docker compose up -d --build

Архив содержит ключ шифрования паролей VPN-панелей. Храните архив с ограниченным доступом.

---

## 🔄 Обновление

    cd /opt/vpnpanel
    git pull
    docker compose up -d --build

---

## 📁 Структура проекта

    vpnpanel/
    ├── server.js           # Backend (Node.js ~500 строк)
    ├── index.html          # Frontend (single-file SPA, vanilla JS)
    ├── install.sh          # Интерактивный установщик
    ├── Dockerfile
    ├── docker-compose.yml
    └── data/               # Создаётся автоматически
        ├── vpnpanel.sqlite     # База данных
        ├── .panel-key          # Ключ шифрования паролей VPN-панелей
        └── password.txt        # Хэш пароля
