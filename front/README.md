# Front de consumo — Git Assistant

Interfaz mínima de una sola pregunta para consumir el endpoint `git_agent_endpoint` sin
exponer credenciales en el navegador.

Consta de dos piezas en el mismo proceso Node:

- **Proxy** (`server.js`): guarda la credencial en el servidor y reenvía cada pregunta a
  `POST /serving-endpoints/<endpoint>/invocations`.
- **Front** (`public/`): HTML/CSS/JS sin build step. Habla solo con el proxy (`/api/ask`).

El mismo código corre de dos maneras: **local** (con un PAT en `.env`) o como **Databricks
App** (donde el runtime inyecta las credenciales del service principal y no hay token que
guardar). Ver [Despliegue como Databricks App](#despliegue-como-databricks-app).

## Una pregunta a la vez (y por qué)

El endpoint es **stateless**: `2- AI Agents/agent.py` usa `session_id` únicamente como
metadata del trace (`mlflow.trace.session`), no tiene checkpointer ni memoria. Si el cliente
no manda el historial en `input`, cada request arranca de cero.

Por eso la UI no es un chat: hay un campo de pregunta y un panel de respuesta que se
reemplaza con la siguiente. Enviar un historial sería simular un hilo que el servidor no
mantiene.

## Por qué un proxy y no llamar a Databricks desde el browser

1. Databricks no habilita CORS en sus endpoints: el navegador bloquea el request.
2. Cualquier token que llegue al JS es visible para el usuario y para cualquiera que abra
   DevTools. El token vive únicamente en `.env`, en el servidor.

Para producción, la opción soportada es una **Databricks App**: el front corre dentro del
workspace, comparte origen con su propia API y la credencial nunca sale del servidor. Ver
[Despliegue como Databricks App](#despliegue-como-databricks-app).

## Requisitos

- Node.js 20 o superior.
- El endpoint ya desplegado (`4.1- AI Model Deployment`).
- Un token con permiso `CAN QUERY` sobre el endpoint.

## Puesta en marcha

```powershell
cd front
Copy-Item env.example .env
# editar .env y completar DATABRICKS_TOKEN
npm install
npm start
```

Abrí <http://localhost:3000>.

### Dónde va el token

En `front/.env`, en la línea:

```
DATABRICKS_TOKEN=dapi...
```

Ese archivo está en `.gitignore`: no se commitea, no se comparte y no se pega en un chat.
Si el token se filtró alguna vez, revocalo en **User Settings → Developer → Access tokens**
y generá uno nuevo.

Para un entorno compartido, en lugar de un PAT se usa un service principal con OAuth M2M
(scope `all-apis`, el que documenta Databricks para tokens de workspace) y el secreto se
inyecta como variable de entorno del proceso, o se lee desde un Databricks secret scope.
El scope no es el límite: el service principal solo puede lo que le habilitan sus permisos.

## Variables de entorno

| Variable | Obligatoria | Descripción |
|---|---|---|
| `DATABRICKS_HOST` | sí | URL del workspace, con o sin `https://`. Ej: `https://dbc-332ce54c-bbb1.cloud.databricks.com` |
| `DATABRICKS_TOKEN` | local | PAT. Dentro de la app va vacío |
| `DATABRICKS_CLIENT_ID` | app | Client ID del service principal. Lo inyecta el runtime |
| `DATABRICKS_CLIENT_SECRET` | app | OAuth secret del service principal. Lo inyecta el runtime |
| `SERVING_ENDPOINT` | no | Nombre del endpoint. Default: `git_agent_endpoint` |
| `PORT` | no | Puerto. Default: `3000`; el runtime lo setea desde `DATABRICKS_APP_PORT` |
| `REQUEST_TIMEOUT_MS` | no | Timeout de la request al endpoint. Default: `180000` |

El proxy elige el modo de autenticación solo: si `DATABRICKS_TOKEN` tiene valor usa ese PAT;
si no, pide un token OAuth M2M con las credenciales del service principal. Si no hay ninguna
de las dos, corta al arrancar con un mensaje que dice cuál falta.

## Despliegue como Databricks App

El runtime de Apps corre Ubuntu 22.04 con Node.js 22, inyecta `DATABRICKS_HOST`, `PORT` y las
credenciales del service principal de la app (`DATABRICKS_CLIENT_ID`,
`DATABRICKS_CLIENT_SECRET`). Por eso el despliegue **no necesita secretos**: `server.js`
canjea esas credenciales por un token OAuth (scope `all-apis`), lo cachea hasta que
expira y lo usa contra `/invocations`.

### Archivos que hacen falta

```
front/
├── app.yaml          # command + health_check
├── package.json      # npm run start → node server.js
├── package-lock.json
├── server.js
└── public/
```

`app.yaml` es el único archivo nuevo: fija el comando, y agrega un health check contra
`/api/health` para que el deploy no se marque como exitoso antes de que el proxy responda.

### Pasos

0. El código tiene que estar **pusheado** a la rama que va a leer la app: el deploy es desde
   Git, así que un cambio local no existe para Databricks hasta que se commitea y se pushea.
1. Crear la app: **Databricks Apps → Create app → Create a custom app**.
2. Fuente: **From Git**, repo `mateoPosada82231/Git-assistant-agent`, branch `main`, y en
   **Source code path** poner `front`. El repo es público, así que no hace falta Git
   credential.
3. Deploy. La primera vez instala `express` y `dotenv` con `npm install`.
4. Dar permiso al service principal de la app: en **Serving → `git_agent_endpoint` →
   Permissions**, agregar el service principal de la app con `CAN QUERY`. O por CLI:

   ```powershell
   databricks permissions update serving-endpoints <endpoint-id> `
     --json '{"access_control_list":[{"service_principal_name":"<client-id>","permission_level":"CAN_QUERY"}]}'
   ```

5. Abrir la URL que muestra la app (`DATABRICKS_APP_URL`).

Sin el paso 4 la app arranca pero cada pregunta devuelve `403` del endpoint, y el proxy
responde `502` avisando que revise el permiso.

### Límites de Free Edition

- Hasta **3 apps** por cuenta.
- La app corre hasta **24 horas** desde que se inició, actualizó o redeployó; después se
  detiene sola. Se puede volver a iniciar desde la UI.
- El cold start del endpoint no cambia: sigue tardando ~1 minuto la primera pregunta.

### Si el endpoint está route-optimized

Los endpoints con route optimization sólo aceptan la URL dedicada y un token pedido con
`authorization_details`; un token pedido sin ese campo devuelve `401 Missing authorization
details`. Este proyecto no lo activa, pero si algún día se activa hay que pedir el token con
`authorization_details` apuntando al endpoint.

## API del proxy

| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/api/health` | Endpoint y workspace configurados (nunca el token) |
| `POST` | `/api/ask` | `{ question }` → `{ answer }` |

Reglas: una pregunta por request, hasta 6000 caracteres, y 12 requests por minuto por IP.

El body que se manda al endpoint es `{"input": [{"role": "user", "content": <pregunta>}]}`,
sin `custom_inputs`: no hay estado de conversación que conservar.

## Verificación

```powershell
npm test
```

24 tests con `node --test`, sin dependencias extra:

- `test/render.test.mjs` — el renderer no permite inyección: HTML escapado, fences, citas,
  código inline, negritas, entidades y fence sin cerrar.
- `test/proxy.test.mjs` — levanta `server.js` contra un mock local y cubre que el body
  enviado sea un único turno con `Bearer`, los `400` de validación, el JSON roto, y el mapeo
  de `401`, `429` y timeout.
- `test/auth.test.mjs` — simula el runtime de Apps: verifica el canje de
  `DATABRICKS_CLIENT_ID`/`SECRET` por un token (`Basic`, `grant_type=client_credentials`,
  scope `all-apis`), que el token emitido sea el que viaja al endpoint, que se reusa
  desde la cache, que ni el secreto ni el token aparezcan en los logs, y que un token
  endpoint inalcanzable responda `502` de autenticación y no un falso timeout.

La prueba real es contra `git_agent_endpoint`, con el token en `.env` o como app desplegada.

## Notas

- `scale_to_zero_enabled` está activo: la primera pregunta después de un rato tarda más
  mientras el endpoint arranca. La UI avisa a los 7 segundos.
- Dentro de una app, todas las consultas salen con el service principal de la app, no con el
  usuario que está mirando la pantalla: la inference table va a registrar ese service
  principal como origen. Si hace falta atribuir por usuario, hay que pasar OAuth del usuario
  (`user_authorization`) y eso lo maneja el runtime, no este proxy.
- Cada request queda registrada en la inference table del endpoint, igual que las consultas
  de `4.1`.
- La respuesta se renderiza con un parser propio (code fences, código inline y negritas)
  que escapa el HTML antes de formatear: el agente no puede inyectar markup.
- El front no usa streaming todavía. Para agregarlo, el endpoint acepta `"stream": true` y
  devuelve SSE; hoy la request es simple y el texto se muestra completo.
