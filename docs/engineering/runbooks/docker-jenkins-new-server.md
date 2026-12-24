# Golden CRM — دليل النشر الكامل

> من الصفر حتى CI/CD على أي سيرفر جديد
> **البيئة:** تجهيز أي سيرفر جديد عبر Docker + Jenkins. البرودكشن الحالي يعمل على PM2 — راجع [production-release-checklist.md](./production-release-checklist.md).

---

## المتطلبات الأولية

- سيرفر Linux (Ubuntu 22.04+)
- Domain مضبوط DNS على IP السيرفر
- Jenkins master يعمل (jenkins.itlandfz.com)
- صلاحية root على السيرفر

---

## 1. تثبيت Docker

> إذا كان Apache2 مثبتاً أوقفه أولاً وإلا سيتعارض مع بورت 80:
> ```bash
> systemctl stop apache2 && systemctl disable apache2
> ```

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
newgrp docker
docker --version
```

---

## 2. إعداد nginx-server (مشترك بين كل المشاريع)

> لازم يشتغل **قبل** أي مشروع لأنه يُنشئ شبكة `proxy-net`.

### إنشاء المجلدات

```bash
mkdir -p /home/Docker/nginx-reverse-proxy/volume/{conf.d,html,certificates}
```

### إنشاء docker-compose.yml

```bash
cat > /home/Docker/nginx-reverse-proxy/docker-compose.yml << 'EOF'
name: nginx-server
services:
  nginx:
    image: nginx:latest
    container_name: nginx-server
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "5"
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./volume/conf.d:/etc/nginx/conf.d
      - ./volume/html:/etc/nginx/html
      - ./volume/certificates:/etc/nginx/certificates
    networks:
      - proxy-net

networks:
  proxy-net:
    name: proxy-net
    driver: bridge
EOF
```

### إنشاء كونفيغ Golden CRM

> الاسم المستخدم في `proxy_pass` هو `app` — وهو اسم الـ service في docker-compose.yml كما يتحلّ على شبكة `proxy-net`.
> يستخدم `resolver 127.0.0.11` (Docker DNS) مع `set $upstream` حتى يتحلّ الاسم عند كل طلب وليس عند الـ reload فقط.

```bash
cat > /home/Docker/nginx-reverse-proxy/volume/conf.d/reverse_proxy.conf << 'EOF'
# One JSON line per request. reqId is the id the app also logs and shows with an
# error, so one search finds both lines. $uri has no query string on purpose: it
# can carry phone numbers and names. Defined once, outside every server block.
log_format golden escape=json
  '{"time":"$time_iso8601","reqId":"$request_id","ip":"$remote_addr",'
  '"method":"$request_method","path":"$uri","status":$status,'
  '"duration":"$request_time","upstream":"$upstream_addr",'
  '"upstreamStatus":"$upstream_status","upstreamTime":"$upstream_response_time"}';

server {
    listen 80;
    server_name YOUR_DOMAIN;

    access_log /var/log/nginx/access.log golden;

    client_max_body_size 150m;

    gzip on;
    gzip_vary on;
    gzip_min_length 1000;
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;

    resolver 127.0.0.11 valid=30s;

    location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot|webp)$ {
        set $upstream app:3000;
        proxy_pass         http://$upstream;
        proxy_http_version 1.1;
        proxy_set_header   Connection      "";
        proxy_set_header   Host            $host;
        expires            1y;
        add_header         Cache-Control "public, immutable";
    }

    location / {
        set $upstream app:3000;
        proxy_pass         http://$upstream;
        proxy_http_version 1.1;
        proxy_set_header   Connection      "";
        proxy_set_header   Host            $host;
        proxy_set_header   X-Real-IP       $remote_addr;
        proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header   X-Request-Id    $request_id;
        proxy_read_timeout 60s;
        add_header         Cache-Control "no-store";
    }
}
EOF
```

> غيّر `YOUR_DOMAIN` للدومين الفعلي.

### تشغيل nginx

```bash
cd /home/Docker/nginx-reverse-proxy
docker compose up -d
docker ps | grep nginx
```

### التأكد من سجل الطلبات

```bash
docker exec nginx-server nginx -t && docker exec nginx-server nginx -s reload
curl -sI http://YOUR_DOMAIN/api/health | grep -i x-request-id
```

رقم من 32 خانة يعني أن nginx يرسل رقم الطلب إلى التطبيق. رقم من 12 خانة يعني أن سطر `X-Request-Id` غير مطبّق، والتطبيق ولّد الرقم بنفسه.

للبحث عن خطأ برقمه المرجعي في السجلين:

```bash
docker logs nginx-server 2>&1 | grep REQUEST_ID
docker compose -p golden-crm logs app 2>&1 | grep REQUEST_ID
```

### لإضافة مشروع جديد لاحقاً

أضف `server { }` block جديد داخل `volume/conf.d/reverse_proxy.conf` ثم:

```bash
docker exec nginx-server nginx -s reload
```

---

## 3. تجهيز مجلد المشروع

```bash
mkdir -p /home/Docker/golden-crm
cd /home/Docker/golden-crm
git clone -b dev https://github.com/Sniperof/GoldenGroup2.git .
```

---

## 4. إنشاء ملف .env

```bash
cd /home/Docker/golden-crm
cp .env.example .env
nano .env
```

القيم المطلوبة:

```env
DATABASE_URL=postgresql://golden:STRONG_PASSWORD@db:5432/golden_crm
POSTGRES_DB=golden_crm
POSTGRES_USER=golden
POSTGRES_PASSWORD=STRONG_PASSWORD
NODE_ENV=production
JWT_SECRET=<openssl rand -hex 32>
CORS_ORIGINS=https://YOUR_DOMAIN
```

> لإنشاء JWT_SECRET: `openssl rand -hex 32`

---

## 5. النشر الأول

> هاي الخطوة تشتغل **مرة وحدة فقط** على سيرفر جديد. بعدها CI/CD يتولى كل شيء.

```bash
cd /home/Docker/golden-crm

# 1. شغّل قاعدة البيانات
docker compose up -d db

# 2. اضبط عدد الـ replicas حسب CPU cores على هالسيرفر
nproc   # خذ الرقم وحطه في docker-compose.yml → deploy.replicas

# 3. ابنِ التطبيق وشغّله (يشغّل عدد replicas = nproc)
# (ينتظر db تلقائياً حتى تصبح healthy بسبب depends_on)
docker compose build app
docker compose up -d app

# 4. شغّل الـ migrations
docker compose run --rm --no-deps \
  -e NODE_ENV=production \
  app \
  node ./node_modules/tsx/dist/cli.mjs packages/api/migrate.ts
```

تحقق من الـ health مباشرة داخل container:

```bash
docker exec golden-crm-app-1 wget -qO- http://127.0.0.1:3000/api/health
# المتوقع: {"status":"ok"}
```

---

## 6. إصلاح النصوص العربية (Mojibake) — مرة وحدة فقط

```bash
cd /home/Docker/golden-crm
docker compose exec -T db \
  psql -U golden -d golden_crm < scripts/fix-mojibake.sql
```

يصلح البيانات العربية في: `roles`, `permissions`, `system_lists`, `system_settings`, `task_type_config`, `emergency_action_types`, `geo_units`, `branches`

---

## 7. إنشاء حساب superadmin

> مرة وحدة فقط بعد أول نشر. السوبر ادمن يُنشأ بدون فرع — يُضاف الفرع من الواجهة بعد الدخول.

لا توجد كلمة سر افتراضية. اختر كلمة سر قوية واحفظها بمدير كلمات السر.

نفّذ هالسطر **لحاله**، واكتب كلمة السر واضغط Enter. ما رح تظهر على الشاشة ولا تنحفظ بسجل الأوامر:

```bash
IFS= read -rsp 'Superadmin password: ' SUPERADMIN_INITIAL_PASSWORD
```

بعدها نفّذ الباقي من نفس الطرفية:

```bash
cd /home/Docker/golden-crm
export SUPERADMIN_INITIAL_PASSWORD

docker compose run --rm --no-deps \
  -e SUPERADMIN_INITIAL_PASSWORD \
  app \
  node ./node_modules/tsx/dist/cli.mjs packages/api/seed-superadmin.ts

unset SUPERADMIN_INITIAL_PASSWORD
```

بعدها ادخل باسم المستخدم `superadmin` وكلمة السر اللي اخترتها.

> لا تحط `SUPERADMIN_INITIAL_PASSWORD` بملف `.env`، لأن حاويات التطبيق كلها بتقرأه.

> إذا الحساب موجود، السكربت ما بيغيّر فيه شي، لا كلمة السر ولا غيرها. يعني ما بينفع لاسترجاع كلمة سر ضايعة.

---

## 8. إعداد Jenkins Agent على السيرفر الجديد

### على السيرفر

```bash
mkdir -p /home/Docker/jenkins-agent
apt-get install -y openjdk-17-jre
```

### على Jenkins master

1. **Manage Jenkins → Nodes → New Node**
   - Node name: اسم السيرفر (مثلاً `prod`)
   - Type: Permanent Agent
2. الإعدادات:
   - Remote root directory: `/home/Docker/jenkins-agent`
   - Labels: نفس اسم الـ Node
   - Launch method: **Launch agents via SSH**
   - Host: IP السيرفر
   - Credentials: أضف SSH username/password أو key
   - Host Key Verification: `Non verifying`
3. احفظ → سيتصل تلقائياً

---

## 9. إعداد Jenkins Pipeline

> الـ pipeline يُكتب مباشرة على Jenkins master (inline script) — لا يوجد Jenkinsfile في الريبو.
> الـ Health Check يستخدم `docker exec` لأن Jenkins agent يشتغل داخل container فـ `localhost` عنده لا يصل لـ nginx.

### على Jenkins master

1. **New Item → Pipeline**
2. تحت **Build Triggers**: فعّل **Trigger builds remotely**
   - Token: `golden-crm-deploy` (أو أي token تختاره)
3. تحت **Pipeline → Pipeline script** الصق (غيّر `label` حسب اسم الـ Node):

```groovy
pipeline {
    agent { label 'prod' }

    options {
        disableConcurrentBuilds()
        timeout(time: 20, unit: 'MINUTES')
    }

    stages {

        stage('Pull') {
            steps {
                sh '''
                    cd /home/Docker/golden-crm
                    git fetch origin dev
                    git reset --hard origin/dev
                '''
            }
        }

        stage('Build & Deploy') {
            steps {
                sh '''
                    cd /home/Docker/golden-crm
                    docker compose build app
                    docker compose up -d app
                '''
            }
        }

        stage('Migrate') {
            steps {
                sh '''
                    cd /home/Docker/golden-crm
                    docker compose run --rm --no-deps \
                        -e NODE_ENV=production \
                        app \
                        node ./node_modules/tsx/dist/cli.mjs packages/api/migrate.ts
                '''
            }
        }

        stage('Health Check') {
            steps {
                sh '''
                    echo "Waiting for app to start..."
                    sleep 15
                    for i in $(seq 1 10); do
                        if docker exec golden-crm-app-1 wget -qO- http://127.0.0.1:3000/api/health; then
                            echo "Health check passed"
                            exit 0
                        fi
                        echo "Attempt $i failed, retrying in 5s..."
                        sleep 5
                    done
                    echo "Health check failed"
                    exit 1
                '''
            }
        }
    }

    post {
        success { echo 'Deploy successful!' }
        failure { echo 'Deploy failed — check logs.' }
    }
}
```

4. احفظ

---

## 10. إعداد GitHub Webhook

احصل على Jenkins API Token:
- Jenkins → اسمك أعلى اليمين → **Configure → API Token → Add new Token**

أضف الـ webhook على GitHub (**Settings → Webhooks → Add webhook**):

| الحقل | القيمة |
|-------|--------|
| Payload URL | `https://USERNAME:API_TOKEN@jenkins.itlandfz.com/job/GoldenGroup/job/goldengroup-qa/build?token=golden-crm-deploy` |
| Content type | `application/json` |
| Which events | `Just the push event` |
| Active | ✓ |

> غيّر `USERNAME` و `API_TOKEN` واسم الـ job حسب السيرفر المستهدف.

---

## التحقق النهائي

```bash
# التطبيق يعمل — من داخل container
docker exec golden-crm-app-1 wget -qO- http://127.0.0.1:3000/api/health

# الـ containers شغّالة — المتوقع: N app replicas + 1 db
docker ps | grep golden-crm

# لوغز الـ replicas
docker compose -f /home/Docker/golden-crm/docker-compose.yml logs app --tail=20
```

---

## مصدر البيانات الأساسية

| البيانات | المصدر |
|----------|--------|
| roles, permissions, role_permission_grants | migration `001` — تلقائي |
| system_lists | migration `001` + migrations لاحقة — تلقائي |
| system_settings, task_type_config, emergency_action_types | migration `001` — تلقائي |
| geo_units, branches | **فارغة** — تُضاف يدوياً بعد النشر |
| superadmin user | يدوي — خطوة 7 |

---

## ملاحظات مهمة

| الموضوع | التفصيل |
|---------|---------|
| الـ migrations | تشتغل يدوياً عبر `migrate.ts` — آمنة للتشغيل المتكرر (idempotent) |
| الـ uploads | محفوظة في Docker volume `golden-crm_uploads` — لا تُحذف عند redeploy |
| قاعدة البيانات | محفوظة في Docker volume `golden-crm_pgdata` — لا تلمسها أبداً في CI/CD |
| بورت الداتا بيز | `5432` مكشوف على الهوست — اتصل مباشرة من DBeaver على IP السيرفر |
| nginx-server | لازم يشتغل أول شيء — ينشئ شبكة `proxy-net` |
| Apache2 | أوقفه قبل تشغيل nginx إذا كان مثبتاً — يتعارض على بورت 80 |
| nginx upstream | استخدم `app` (اسم الـ service) وليس `golden-crm-app` — هذا هو الاسم الصحيح على `proxy-net` |
| nginx resolver | `resolver 127.0.0.11` مطلوب مع `set $upstream` حتى يعمل الـ reload بدون أخطاء |
| IPv6 / healthcheck | Alpine يحلّ `localhost` كـ IPv6 — استخدم `127.0.0.1` دائماً في الـ healthcheck |
| superadmin | شغّل سكريبته مرة وحدة بعد أول deploy، وكلمة السر من `SUPERADMIN_INITIAL_PASSWORD`. إعادة التشغيل ما بتغيّر حساب موجود |
| Jenkins pipeline | inline script على Jenkins master — لا يوجد Jenkinsfile في الريبو |
| Jenkins health check | يستخدم `docker exec` لأن Jenkins agent container لا يصل لـ nginx عبر `localhost` |
| CI/CD | يبني ويعيد تشغيل `app` فقط — `db` لا تتأثر أبداً |
| الـ replicas | عدد الـ replicas = ناتج `nproc` — عدّل `deploy.replicas` في `docker-compose.yml` قبل أول deploy |
| توزيع الطلبات | nginx يوزّع تلقائياً على كل الـ replicas عبر Docker DNS round-robin |
| PostgreSQL tuning | إعدادات الأداء محسوبة لـ 8GB RAM — عدّل `command` في `docker-compose.yml` حسب السيرفر |
| log rotation | Docker logs محدودة بـ 10MB × 5 ملفات لكل container — لا يملأ الـ disk |
