# Bitácora — Git Assistant Agent

**Entorno:** Databricks · Unity Catalog, Delta Lake, Vector Search, MLflow
**Repositorio:** `bootcamp-IA`, rama `main`
**Última actualización:** 2026-12-08

Las cuatro fases corren en Databricks y el endpoint `git_agent_endpoint` responde consultas de Git. Quedan dos límites que no dependen del código: este workspace rechaza las inference tables para endpoints de agente —así que `4.2` funciona pero no tiene datos para leer— y ninguna Databricks App puede abrirse sin que el usuario se autentique.

---

## De dónde salió

El material de partida era un curso sobre asistentes RAG con ejemplos de teléfonos. De ahí quedaron la forma del pipeline y nada más: el dominio se reemplazó completo por documentación de Git, incluidas las tablas, el índice, las funciones, el modelo y el endpoint. Arrastrar restos del curso fue, durante buena parte del trabajo, la causa más repetida de errores.

Lo que sí se conservó es la idea de un schema único, `git-assistnat-agent`, donde conviven tablas, funciones, caché y checkpoints. Como el nombre lleva guiones, todo identificador SQL necesita backticks; olvidarlo rompe notebooks de a uno por vez y no siempre en la celda que uno está mirando.

## Fase 1 — RAG

Bronze lee las tres carpetas del dataset con `binaryfile` y agrega `ingestion_time`. Se decidió leer las tres y no solo las guías para que el índice cubriera también el recetario de situaciones y el troubleshooting.

Silver decodifica los `.md` y `.txt` directo a UTF-8, sin LLM: son texto plano y `ai_parse_document` no aporta nada ahí. El único archivo que pasa por un modelo es el CSV de errores, que se convierte a tabla markdown con `ai_query` sobre `databricks-gpt-oss-20b`.

Gold hace el chunking con `RecursiveCharacterTextSplitter` (`chunk_size=1500`, `chunk_overlap=150`) dentro de un `pandas_udf` + `explode`, respetando los separadores `== page ==` para no cortar los documentos donde no corresponde. Cada chunk sale con un `id` de `monotonically_increasing_id()`.

El índice `git_vs_index` es Delta Sync sobre `gold_docs_chunked` (`TRIGGERED`), con embeddings de `databricks-gte-large-en`. El notebook deja probadas las cuatro formas de búsqueda —semántica, full-text, híbrida y con filtro por `path`— más un reranking con `flashrank`. Habilitar Change Data Feed en la tabla gold es requisito para que el índice se sincronice, y es el paso que uno olvida cuando rehace el pipeline de cero.

## Fase 2 — Agentes

Las tres funciones UC (`search_git_docs`, `get_current_user`, `build_reference`) resuelven la parte determinística; el agente solo decide cuándo llamarlas. `git_agent` es un `ToolCallingAgent` sobre `databricks-gpt-oss-120b` que combina esas funciones con un `VectorSearchRetrieverTool` sobre el índice, y se expone como `mlflow.pyfunc.ResponsesAgent`.

El notebook incluye pruebas de `predict` y `predict_stream`, el logging del modelo, una validación previa al despliegue, el registro en Unity Catalog y el despliegue con `agents.deploy` y `scale_to_zero=True`.

## Fase 3 — Evaluación

`3.1` corre `mlflow.genai.evaluate` sobre preguntas de Git con hechos esperados, usando tres scorers de guidelines (formato, comandos, referencias) y los tres de recuperación (`RetrievalRelevance`, `RetrievalGroundedness`, `RetrievalSufficiency`).

Dos cosas hubo que forzar para que la evaluación midiera algo. La primera: `ResponsesAgent` se auto-traza, y eso hace que MLflow no envuelva el wrapper durante `evaluate`, así que la raíz del trace llegaba sin los datos de la fila; se resolvió con un `@mlflow.trace` explícito en los dos wrappers. La segunda: los scorers de recuperación quedaban en null porque el agente no siempre emite un span `RETRIEVER`, así que `run_agent` consulta siempre el índice antes de llamar al agente. La corrida real puntúa en las seis dimensiones; en una pregunta los scorers de recuperación fallan porque el contexto no alcanzó, que es evaluación funcionando, no un defecto.

El alias `challenger` se registra acá y no en `2.4`, porque `2.4` solo hace `register_model` y sin alias `models:/...@challenger` no resuelve.

## Fase 4 — Despliegue y monitoreo

`4.1` toma la última versión registrada del modelo con `MlflowClient` en vez de hardcodear un número, y crea o actualiza `git_agent_endpoint` con `ServedEntityInput` —`served_models` está deprecado— con `scale_to_zero_enabled=True` y `workload_size="Small"`. Ser re-ejecutable importa: `create_and_wait` falla si el endpoint ya existe, así que se consulta primero y se usa `update_config_and_wait` cuando corresponde.

La captura de payloads necesitó dos intentos. El camino viejo, `auto_capture_config`, ya no se puede usar: la plataforma responde `Legacy inference tables have been deprecated`. La alternativa vigente es AI Gateway (`put_ai_gateway` + `AiGatewayInferenceTableConfig`), y solo se puede configurar sobre un endpoint que ya existe. Acá apareció el límite del workspace: la llamada devuelve `NotFound: Inference table is not currently supported for this endpoint type in this workspace`. Como en ese punto el endpoint ya está sirviendo, `4.1` captura el error, avisa y deja `inference_table_name = None`, en lugar de abortar un notebook que ya hizo lo importante.

`4.2` lee esa tabla y calcula tokens con `tiktoken` y toxicidad con `evaluate`, escribiendo en streaming (`trigger(availableNow=True)`) a `git_agent_processed_inferences`. Tres detalles lo hacían fallar: los tokens vienen nulos y `tiktoken` no los tolera (`fillna("")` en el UDF), `status_code` no siempre es string (cast antes de comparar), y los metadatos del payload cambian de nombre según la variante de inference table, así que se descartan solo las columnas que existen. Además el nombre de la tabla lleva el schema con guiones: `spark.table` necesita backticks.

## El front

El navegador no puede llamar a Databricks —los endpoints no habilitan CORS— y un token en el JavaScript queda expuesto, así que `front/` sirve la interfaz y reenvía desde Node. El navegador solo habla con `/api/ask`, mismo origen, sin credenciales a la vista.

La UI es de una sola pregunta, no un chat, y eso es una consecuencia del servidor: el agente es stateless (`session_id` solo etiqueta el trace de MLflow), así que guardar historial simularía un hilo que nadie mantiene. Cada respuesta reemplaza a la anterior.

Corre de dos maneras con el mismo código. Local, con un PAT en `.env`. Y como Databricks App, donde no hay token en ningún lado: el runtime inyecta `DATABRICKS_HOST`, `PORT` y las credenciales del service principal de la app, y el proxy las canjea por un token OAuth que cachea hasta que expira. El scope es `all-apis` y no uno más fino a propósito: el secreto lo emite el runtime, no nosotros, y pedir un scope que no tiene devuelve `invalid_scope` en cada request. El límite real es el permiso `CAN QUERY` sobre el endpoint.

## Decisiones que vale la pena recordar

- **Proxy propio en vez de llamar a Databricks desde el navegador.** Sin CORS y sin exponer el token, la única opción era mover la llamada al servidor.
- **El front se despliega como Databricks App, no en Vercel ni Netlify.** Netlify rechaza el cold start de ~1 minuto (funciones síncronas de 60 s, no configurables); Vercel lo aguanta pero obliga a reescribir el proxy como handler y a mover el rate limit a un KV. La app corre dentro del workspace, mantiene el proceso vivo, comparte origen y no necesita secretos. El costo son los límites de Free Edition: tres apps, auto-stop a las 24 horas y tráfico atribuido al service principal, no al usuario.
- **Una pregunta en vez de un chat.** Ya explicado: el agente no guarda estado.
- **`4.1` captura el rechazo de inference tables en vez de fallar.** Un notebook que ya desplegó el endpoint no debería abortar por un extra opcional.
- **Referencia forzada al índice en la evaluación.** Sin span `RETRIEVER` los scorers de recuperación no tienen qué medir.
- **Versión dinámica del modelo.** `4.1` lee `max(version)`, así el notebook sigue sirviendo después de re-registrar `git_agent`.

## Tropezones

| Qué pasó | Por qué |
|---|---|
| SQL roto por el schema | `git-assistnat-agent` tiene guiones: backticks en todo identificador |
| `%run ../Includes/Lab_Setup` no resolvía | Faltaba `Includes/`; se creó y se movió el notebook |
| Trace de evaluación sin los datos de la fila | El auto-trace de `ResponsesAgent`; se agregó `@mlflow.trace` explícito |
| Scorers de recuperación en null | El agente no siempre emite span `RETRIEVER`; se consulta el índice antes |
| `models:/...@challenger` no resolvía | El alias nunca se registraba; se registra en `3.1` |
| `Legacy inference tables have been deprecated` | `auto_capture_config` está muerto; se pasó a `put_ai_gateway` |
| Inference table rechazada por el workspace | No es un bug nuestro: se captura y el monitoreo queda sin datos |
| Build de la app: `Error installing packages` | Un BOM al inicio de `package.json`. Node lo tolera, npm no |
| El agente contestaba `Max iterations reached. Stopping.` | El loop ejecutaba una sola herramienta por turno; ver abajo |
| `ai_query` contra el endpoint: `Invalid response format in ResponseAgent remote response` | El agente devuelve ítems de tool-calling dentro de `output`, que el parser de `ai_query` no acepta. La celda de `4.1` consulta con el cliente de Responses, que es el camino documentado para un `ResponsesAgent` |

El de las iteraciones merece una línea aparte, porque no fue un typo. El loop miraba `messages[-1]` para decidir qué hacer, pero el agregador de MLflow appendea primero el texto del asistente y **después** cada `function_call` del turno. Con texto más dos herramientas —el caso normal— solo se ejecutaba la última, las demás quedaban sin respuesta, el modelo las volvía a pedir y a las diez vueltas aparecía el mensaje. Ahora el loop ejecuta todas las llamadas nuevas del turno y termina cuando una vuelta no trae ninguna; `max_iter` pasó a contar turnos del modelo en vez de pasos de control.

El resto de los tropiezos tiene una sola causa: restos del curso. Tablas `raw/*.csv` inexistentes, descarga desde S3 de un dataset que ya estaba en el volumen, nombres de teléfonos en modelos e índices. Se fueron eliminando a medida que aparecían.

## Estado

Completado: pipeline Bronze → Silver → Gold, índice y sus pruebas, funciones UC, agente registrado y desplegado, evaluación con las seis métricas, Fase 4 con el endpoint respondiendo, y el front con 24 tests que no necesitan Databricks.

Pendiente: re-ejecutar `2.4` y después `4.1` para que el endpoint sirva la versión con el loop corregido; la captura de payloads necesita un workspace que soporte inference tables para endpoints de agente (o una tabla propia); correr el front contra el endpoint real y guardar la evidencia; y confirmar el primer deploy exitoso de la app.

Una última cosa para quien la reciba: las Databricks App no pueden hacerse públicas. Todo usuario se autentica contra el workspace, y para que otro la abra hace falta darle `CAN USE` sobre la app —no necesita permiso sobre el endpoint, porque el proxy usa la identidad de la app.

---

## Hitos

El recorrido completo está en `git log`; estos son los commits que marcan cada etapa.

- `ba0dc96`, `a55df52` — cargan el dataset: guías, recetario y troubleshooting.
- `c6535aa` — refactor al dominio Git: modelo, evaluación y tool-calling.
- `99d31c8`, `c3c060d` — cierre de la evaluación, con trace propio y alias.
- `320e0c2`, `ccede9f`, `4eedc2c` — Fase 4: notebooks, AI Gateway y la guarda para workspaces que rechazan inference tables.
- `2a27f15` — backticks que faltaban en `4.2`.
- `ffcaf63`, `edf7a54` — el front y el fix del BOM.
