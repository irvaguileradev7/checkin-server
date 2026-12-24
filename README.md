# Checkin Client

Interfaz web de control de asistencia (React + Vite). Requiere la API del repositorio **checkin-server**.

## Requisitos
- Node.js 18 o superior
- La API corriendo (por defecto en `http://localhost:3000`)

## Instalación
```bash
npm install
npm run dev          # http://localhost:5173
```
En desarrollo, Vite redirige `/api` a `http://localhost:3000` (ver `vite.config.js`). Si tu API usa otro puerto, cámbialo ahí.

## Scripts
| Comando | Qué hace |
|---|---|
| `npm run dev` | Servidor de desarrollo (accesible en red local) |
| `npm run build` | Genera `dist/` para producción |

## Estructura
```
src/
  App.jsx     rutas, login, marcación (cámara/QR), registros, usuarios, roles, configuración, auditoría
  ui.jsx      estructura (barra lateral, encabezado), notificaciones, inicio y vacaciones
  api.js      cliente de la API (token en localStorage)
  style.css   estilos y animaciones
```

## Vistas (se muestran según los permisos del rol)
Inicio, Marcar, Registros (filtros, PDF, CSV, corrección de marcaciones), Vacaciones, Mi perfil, Empleados, Incidencias, Pantalla QR / Mi QR (home office), Descansos y home office, Usuarios, Roles, Auditoría y Configuración.

## Personalización (Configuración)
- Nombre, color y logo de la empresa.
- Barra superior: barra lateral con encabezado, clásica, o menú hamburguesa (logo/nombre a la izquierda o al centro, botón a la izquierda o derecha).
- Horarios, tolerancia, límites de horas extra, aviso de privacidad, vacaciones acumulables o no, API key de nómina.

Los despliegues (notificaciones, menús) se cierran al hacer clic fuera o con Esc. Respeta "reducir movimiento" del sistema.

## Notas
- **La cámara solo funciona con HTTPS** (o en `localhost`). Para probar desde un celular necesitas un túnel HTTPS o un dominio con certificado.
- Usa `lucide-react` para los iconos; `html5-qrcode` para escanear y `qrcode.react` para mostrar el QR.

## Producción
```bash
npm run build
```
Sirve `dist/` con Nginx y reenvía `/api` a la API. Ejemplo:
```nginx
server {
  listen 443 ssl;
  server_name asistencia.tuempresa.com;
  # ssl_certificate ...; ssl_certificate_key ...;

  root /var/www/checkin-client/dist;
  index index.html;

  location /api/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
  location / {
    try_files $uri /index.html;   # rutas del cliente (React Router)
  }
}
```
Si el cliente y la API van en dominios distintos, cambia la URL base en `src/api.js` y configura CORS en el servidor.
