# Ilgee — хурдан файл илгээх сайт

Том файлаа бүртгэлгүйгээр хурдан илгээж, холбоосоор хуваалцах вэб апп.
**Ямар ч npm хамаарал байхгүй** — зөвхөн Node.js (>= 18.15).

## Боломжууд

- ⚡ **Маш хурдан upload**: файлыг 8 MB-ийн хэсгүүдэд (chunk) хувааж, 6–8 хэсгийг зэрэг илгээнэ. Сүлжээ тасарвал тухайн хэсгийг автоматаар дахин илгээнэ (exponential backoff).
- 📁 Олон файл, **хавтас чирж оруулах**, Ctrl+V-ээр буулгах
- 🔒 Нууц үгээр хамгаалах (scrypt hash), 1 / 3 / 7 / 14 хоногийн дараа автоматаар устах
- 📦 Бүх файлыг **ZIP-ээр татах** (серверт шахалт хийхгүй stream хийдэг тул санах ой, CPU бараг зарцуулахгүй; 4 GB-аас дээш файлд zip64)
- ⏯ Нэг файл татахад `Range` дэмжинэ (таслагдсан татаж авалтыг үргэлжлүүлнэ)
- 📱 Утас, таблет, компьютер — responsive дизайн, iOS дээр zoom хийхгүй, safe-area дэмжинэ
- ✨ Зөөлөн анимациуд: зөвхөн `transform`/`opacity` ашигладаг (GPU), `backdrop-filter` ашиглаагүй тул сул утсан дээр ч гацахгүй. `prefers-reduced-motion` дэмжинэ.
- Хурд, үлдсэн хугацаа, явцын бөгж, upload явагдаж байхад дэлгэц унтрахгүй (Wake Lock)
- Сүүлд илгээсэн холбоосууд (localStorage) — хуулах, устгах

## Ажиллуулах

```bash
npm start
```

Дараа нь http://localhost:3000 нээнэ.

Тест:

```bash
npm test
```

### Тохиргоо (environment variables)

| Хувьсагч | Анхдагч | Тайлбар |
|---|---|---|
| `PORT` | `3000` | Порт |
| `HOST` | `0.0.0.0` | Сонсох хаяг |
| `DATA_DIR` | `./data` | Файл хадгалах хавтас |
| `MAX_TOTAL_BYTES` | 20 GB | Нэг илгээлтийн дээд хэмжээ |
| `MAX_FILES` | `2000` | Нэг илгээлтэд дээд файлын тоо |
| `CHUNK_SIZE` | 8 MB | Chunk хэмжээ |
| `MIN_FREE_BYTES` | 1 GB | Дискэнд үлдээх хамгийн бага сул зай |

## Production (nginx + HTTPS)

Хамгийн хурдан ажиллахын тулд nginx-ийг HTTP/2-той, request buffering-гүй тохируулна:

```nginx
server {
    listen 443 ssl http2;
    server_name example.mn;

    client_max_body_size 20m;        # chunk (8 MB)-ээс их байх ёстой
    proxy_request_buffering off;     # chunk-ийг шууд Node руу дамжуулна
    proxy_buffering off;             # татаж авалтыг шууд stream хийнэ
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## Бүтэц

```
server.js          HTTP сервер, API, ZIP stream, цэвэрлэгээ
public/index.html  Нэг хуудастай UI
public/style.css   Дизайн, анимаци
public/app.js      Upload engine (зэрэгцээ chunk), router, download хуудас
test/e2e.js        API end-to-end тест
```

### API

| Method | Path | |
|---|---|---|
| `POST` | `/api/transfers` | Илгээлт үүсгэх → `{id, key, chunkSize}` |
| `PUT` | `/api/transfers/:id/files/:fi/chunks/:ci` | Chunk илгээх (`X-Upload-Key`) |
| `POST` | `/api/transfers/:id/complete` | Дуусгах |
| `DELETE` | `/api/transfers/:id` | Устгах (`X-Upload-Key`) |
| `GET` | `/api/transfers/:id` | Мэдээлэл (нууц үгтэй бол `{locked:true}`) |
| `POST` | `/api/transfers/:id/unlock` | Нууц үг шалгаж token авах |
| `GET` | `/dl/:id/:fi` | Нэг файл татах |
| `GET` | `/dl/:id/zip` | Бүгдийг ZIP-ээр татах |
