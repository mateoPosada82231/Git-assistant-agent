# Bitácora del Proyecto — Git Assistant Agent

**Proyecto:** Asistente RAG sobre documentación de Git
**Entorno:** Databricks (Unity Catalog + Delta Lake + Vector Search + MLflow)
**Repositorio:** `bootcamp-IA`
**Rama:** `main`
**Última actualización:** 2026-12-07
**Estado:** Fases 1 (RAG), 2 (AI Agents) y 3 (Evaluación) completadas. Fase 4 desplegada: el endpoint `git_agent_endpoint` responde, pero este workspace no habilita inference tables para endpoints de agente, así que `4.2` queda sin datos. Front de consumo implementado en `front/`.

---

## 1. Objetivo

Construir un asistente capaz de responder preguntas sobre Git usando como base de conocimiento un dataset propio de documentación (guías, matrices de situaciones y troubleshooting). El proyecto recorre el ciclo completo en Databricks:

1. Ingesta de documentos a un volumen de Unity Catalog.
2. Pipeline Medallion (Bronze → Silver → Gold) hasta chunks listos para búsqueda.
3. Índice de Vector Search para recuperación semántica.
4. Funciones de Unity Catalog y agente tool-calling registrado y desplegable.

---

## 2. Alcance de esta bitácora

Esta bitácora cubre lo trabajado hasta el momento:

- **Fase 1 — RAG:** preparación de datos y creación del índice vectorial.
- **Fase 2 — AI Agents:** funciones UC y agente tool-calling.
- **Fase 3 — Evaluación:** evaluación con `mlflow.genai.evaluate`, guidelines y scorers de recuperación.
- **Fase 4 — Despliegue y monitoreo:** endpoint dedicado en Model Serving, inference tables y monitoreo en línea de tokens y toxicidad.

---

## 3. Dataset

El dataset vive en el volumen:

```
/Volumes/workspace/git-assistnat-agent/dataset
```

| Carpeta | Contenido | Formato |
|---|---|---|
| `guias/` | 11 documentos de guías de Git (comandos, ramas, commits, SSH, tags, PRs, conflictos, seguridad, stash, aliases) | `.md` y `.txt` |
| `matrices/` | Recetario de situaciones comunes de Git | `.md` |
| `troubleshooting/` | Errores de terminal y sus soluciones | `.csv` |

Total: 13 archivos.

---

## 4. Arquitectura del pipeline

```
Volumen UC (dataset)
        │
        ▼
1.1A Bronze  →  bronze_docs_raw        (binario + ingestion_time)
        │
        ▼
1.1B Silver  →  silver_docs_parsed     (texto plano; CSV → markdown)
        │
        ▼
1.1C Gold    →  gold_docs_chunked      (chunks + id)
        │
        ▼
1.2 Vector Search  →  git_vs_index     (Delta Sync Index + embeddings)
        │
        ▼
2.3 UC Functions  →  search_git_docs, get_current_user, build_reference
        │
        ▼
2.4 Agente tool-calling  →  git_agent  (MLflow + UC + Vector Search)
        │
        ▼
4.1 Deployment  →  git_agent_endpoint  (Model Serving + inference table)
        │
        ▼
4.2 Monitoring  →  git_agent_processed_inferences  (tokens + toxicidad)
```

Infraestructura común: `Includes/Lab_Setup.ipynb` define `ProjectSetup`, que fija catálogo, schema, volumen del dataset, `_cache` y `_checkpoint`.

---

## 5. Fase 1 — RAG

### 5.1 Bronze — `1.1A- Data Prep (Bronze).py`

- Lee las tres carpetas del dataset (`guias`, `matrices`, `troubleshooting`) con `spark.read.format("binaryfile")`.
- Agrega `ingestion_time` con `current_timestamp()`.
- Persiste en la tabla **`bronze_docs_raw`**.

Decisión: leer las tres carpetas en lugar de una sola, para que el índice cubra también matrices y troubleshooting.

### 5.2 Silver — `1.1B- Data Prep (Silver).py`

- Los archivos `.md` y `.txt` ya son texto: se decodifican directamente con `decode(content, 'UTF-8')`, sin LLM.
- El `.csv` se convierte a tabla markdown con `ai_query` usando el endpoint `databricks-gpt-oss-20b`.
- Resultado: tabla **`silver_docs_parsed`** con `path` y `plain_text`.
- Incluye una celda de verificación del CSV convertido.

Decisión: no usar `ai_parse_document` para markdown/texto, porque el dataset no son PDFs y el parseo estructurado no aporta valor.

### 5.3 Gold — `1.1C- Data Prep (Gold).py`

- Chunking con `RecursiveCharacterTextSplitter`:
  - `chunk_size = 1500`
  - `chunk_overlap = 150`
  - separadores: `== page ==`, doble salto, salto, espacio y vacío.
- Chunking distribuido con `pandas_udf` + `explode`.
- Agrega `id` con `monotonically_increasing_id()`.
- Persiste en la tabla **`gold_docs_chunked`** con `path`, `chunk` e `id`.

### 5.4 Vector Search — `1.2- Creating Vector Search.py`

- Endpoint: **`vs_endpoint`** (tipo `STANDARD`), creado si no existe.
- Habilita Change Data Feed en `gold_docs_chunked`.
- Índice Delta Sync: **`git_vs_index`**.
  - `primary_key = "id"`
  - `embedding_source_column = "chunk"`
  - `embedding_model_endpoint_name = "databricks-gte-large-en"`
  - `pipeline_type = "TRIGGERED"`
- Pruebas incluidas:
  - búsqueda semántica,
  - búsqueda full-text,
  - búsqueda híbrida,
  - búsqueda con filtro por `path`,
  - reranking con `flashrank`.

---

## 6. Fase 2 — AI Agents

### 6.1 UC Functions — `2.3- Agents with UC Functions.py`

Funciones creadas en `git-assistnat-agent`:

| Función | Tipo | Descripción |
|---|---|---|
| `search_git_docs(search_term STRING)` | SQL | Busca chunks de la documentación Git por término y devuelve `path` y `chunk`. |
| `get_current_user()` | SQL | Devuelve el usuario de la sesión. |
| `build_reference(path, chunk)` | Python UC | Arma una referencia corta con el nombre de archivo y los primeros 200 caracteres del chunk. |

Todas se apoyan en la tabla `gold_docs_chunked` y en `project.catalog` / `project.schema`.

### 6.2 Agente tool-calling — `2.4- driver (git_agent).py`

- Implementa un `ToolCallingAgent` basado en `mlflow.pyfunc.ResponsesAgent`.
- Herramientas:
  - funciones UC de `workspace.git-assistnat-agent.*`,
  - `VectorSearchRetrieverTool` sobre `workspace.git-assistnat-agent.git_vs_index`.
- LLM: `databricks-gpt-oss-120b`.
- System prompt orientado a Git.
- Incluye pruebas manuales (`predict` y `predict_stream`), logging del modelo, validación pre-despliegue, registro como **`git_agent`** y despliegue con `agents.deploy`.

### 6.3 Registro y despliegue

- Modelo registrado en Unity Catalog como `git_agent`.
- Despliegue configurado con `scale_to_zero=True`.

---

## 7. Fase 3 — Evaluación

### 7.1 Notebook `3.1- Evaluation Techniques.py`

- Carga `git_agent` (versión 1) y corre `mlflow.genai.evaluate` sobre un dataset de preguntas de Git con hechos esperados (`expected_facts` / `expected_response`).
- Scorers: tres `Guidelines` (formato de respuesta, uso de comandos Git, referencias a la documentación) y tres de recuperación (`RetrievalRelevance`, `RetrievalGroundedness`, `RetrievalSufficiency`).
- Última celda: registra el alias `challenger` y evalúa la versión 1 contra la versión más reciente.

### 7.2 Resultado

Ejecutado en Databricks: los seis scorers corren en todas las filas. En una de las preguntas los scorers de recuperación fallaron porque el contexto recuperado no fue suficiente para el juez; en el resto puntúan. Es el comportamiento esperado de la evaluación, no un defecto del notebook.

---

## 8. Fase 4 — Despliegue y monitoreo en línea

### 8.1 Notebook `4.1- AI Model Deployment.py`

- Reutiliza `Includes/Lab_Setup.ipynb` como el resto del proyecto (`project` en lugar del `course` del material original).
- Resuelve la última versión registrada de `git_agent` con `MlflowClient` en lugar de hardcodear un número de versión.
- Crea (o actualiza si ya existe) el endpoint **`git_agent_endpoint`** con `WorkspaceClient.serving_endpoints`:
  - `scale_to_zero_enabled = True`,
  - `workload_size = "Small"`,
  - configuración armada con `ServedEntityInput` (en lugar del `served_models` deprecado).
- Habilita las inference tables de **AI Gateway** con `put_ai_gateway` sobre `project.catalog` / `project.schema` (prefijo `git_agent_endpoint`). El `auto_capture_config` legacy ya no se puede usar: la plataforma lo rechaza con `Legacy inference tables have been deprecated`.
- El endpoint genera la inference table **`git_agent_endpoint_payload`**.
- Consulta de prueba con `ai_query` sobre un `VALUES` de preguntas de Git, como reemplazo de la tabla de tickets del curso.
- La última celda solo muestra la tabla si ya existe; la inference table aparece después de la primera request y el log puede tardar hasta una hora.

### 8.2 Notebook `4.2- Online Monitoring.py`

- Lee la inference table **`git_agent_endpoint_payload`**.
- `unpack_requests` extrae la última pregunta del request (`input[*].content`) y el último texto de la response (`output[*].content[*].text`), filtrando `status_code = 200`.
- Calcula por fila:
  - `token_count_input` / `token_count_output` con `tiktoken`,
  - `toxicity_input` / `toxicity_output` con `evaluate` (modelo de toxicidad).
- Escribe en streaming (`trigger(availableNow=True)`) a la tabla **`git_agent_processed_inferences`**, con checkpoint en `{project.cache_volume}/git_agent_processed_inferences`.
- Antes de escribir descarta las columnas de metadatos del payload, pero solo las que existen en la tabla real: las inference tables legacy y las de AI Gateway usan nombres distintos (`date`/`timestamp_ms` vs. `request_date`/`request_time`/`requester`).

### 8.3 Front de consumo (`front/`)

- Interfaz de **una sola pregunta**: un campo de entrada y un panel de respuesta que se reemplaza con la siguiente. No hay chat ni hilo.
- El agente es **stateless**: en `2- AI Agents/agent.py` el `session_id` solo alimenta `mlflow.trace.session`; no hay checkpointer ni memoria. Mandar historial desde el front simularía un hilo que el servidor no mantiene.
- Un proxy en Node (`server.js`) sirve el front estático y reenvía `POST /api/ask` a `POST /serving-endpoints/git_agent_endpoint/invocations` con `{"input": [{"role": "user", "content": ...}]}`.
- El token vive en `front/.env` (gitignored) y nunca llega al navegador; `env.example` es la plantilla.
- El front y el proxy comparten origen (`npm start` sirve ambos), así que no hay CORS y el navegador nunca ve credenciales.
- **También corre como Databricks App** (`front/app.yaml`): el runtime inyecta `DATABRICKS_HOST`, `PORT` y las credenciales del service principal de la app, y `server.js` las canjea por un token OAuth M2M (scope `all-apis`) que cachea hasta que expira. En ese modo no hay ningún secreto en el repo ni en `.env`.
- Paleta: fondo gris oscuro (`#1f2227`), superficies `#272b31` y naranja de Git (`#f05033`) como color principal.
- La respuesta se renderiza con un parser propio (code fences, código inline, negritas) que escapa el HTML antes de formatear.
- `README.md` y `front/README.md` documentan variables, endpoints del proxy, límites (una pregunta de hasta 6000 caracteres, 12 requests por minuto por IP) y el despliegue paso a paso.
- Verificación sin Databricks: `npm test` corre 24 tests — renderer (escape de HTML antes de formatear), proxy contra un mock local (un único turno con `Bearer`, validación, `400`, JSON roto, `401` → `502`, `429` → `503`, timeout → `504`) y el canje de credenciales del service principal (token OAuth, cache, que ni el secreto ni el token toquen los logs, y que un token endpoint inalcanzable dé `502` de autenticación en lugar de un falso timeout).

---

## 9. Decisiones de diseño

1. **Adaptación del dataset:** el material original era de un curso con ejemplos de teléfonos. Se reemplazó por documentación de Git y se eliminaron todas las referencias al dominio anterior (tablas `smartphones`/`inventory_stock`, agente `dphone_agent`, índice `dphone_vs_index`, preguntas y guidelines de ejemplo).
2. **Schema único `git-assistnat-agent`:** tablas, funciones, caché y checkpoints viven en el mismo schema que el volumen del dataset.
3. **Identificadores con guiones:** como el schema contiene guiones, todo SQL usa backticks (`` `git-assistnat-agent` ``). Ejemplo: `ALTER TABLE \`workspace\`.\`git-assistnat-agent\`.gold_docs_chunked ...`.
4. **`dataset_volume` explícito:** no se deriva del schema; se fija a `/Volumes/workspace/git-assistnat-agent/dataset`.
5. **Sin descarga desde S3:** se eliminó `download_dataset`; el dataset ya está en el volumen.
6. **Silver sin `ai_parse_document`:** markdown y texto se decodifican directo; solo el CSV pasa por LLM.
7. **Chunking por páginas:** los separadores respetan `== page ==` para conservar la estructura de los documentos.
8. **Span de referencia en la evaluación:** `run_agent` consulta siempre `git_vs_index` antes de llamar al agente para garantizar un span `RETRIEVER` en el trace; sin él, los tres scorers de recuperación quedan en null.
9. **`@mlflow.trace` explícito en los wrappers:** el autotraceo de `ResponsesAgent` hace que MLflow no envuelva el `predict_fn` durante `evaluate`, así que la raíz del trace no llevaba los datos de la fila.
10. **Alias `challenger` registrado en `3.1`:** `2.4` solo hace `register_model`; sin `set_registered_model_alias`, `models:/...@challenger` no resuelve.
11. **Endpoint dedicado de Fase 4:** `2.4` despliega la línea base con `agents.deploy`; `4.1` promueve la última versión registrada a un endpoint propio (`git_agent_endpoint`) para separar el despliegue operativo del notebook de autoría.
12. **Inference tables por AI Gateway:** el endpoint habilita la captura con `put_ai_gateway` + `AiGatewayInferenceTableConfig` (prefijo `git_agent_endpoint`), porque `auto_capture_config` (inference tables legacy) está deprecado y la API exige `enabled=false`. Así `4.2` tiene una tabla de payloads estable (`git_agent_endpoint_payload`).
13. **Requests de prueba sin tabla de tickets:** el proyecto no tiene un sistema externo de tickets, así que `4.1` consulta un `VALUES` con preguntas de Git. En producción, la aplicación que use el endpoint genera el tráfico real.
14. **Versión dinámica del modelo:** `4.1` toma `max(version)` del modelo registrado para que el notebook siga funcionando después de re-registrar `git_agent` en `2.4`.
15. **Endpoint configurado con `ServedEntityInput`:** `4.1` usa `served_entities` tipados en lugar de `served_models` + `from_dict`, porque `served_models` está deprecado en la API de Serving. La captura de payloads se habilita después, con `put_ai_gateway`, porque las inference tables solo se configuran sobre un endpoint existente.
16. **Metadatos del payload tolerantes al tipo de tabla:** `4.2` descarta solo las columnas de metadatos que existen, porque el material del curso asumía una única variante de inference table y el `drop` de una columna inexistente aborta el notebook.
17. **Guarda de primera ejecución:** `4.1` y `4.2` verifican con `spark.catalog.tableExists` que la inference table ya exista antes de mostrarla, para que la primera corrida no falle mientras el endpoint todavía no registró tráfico.
18. **Inference tables no garantizadas por workspace:** `put_ai_gateway` puede devolver `NotFound: Inference table is not currently supported for this endpoint type in this workspace`. Como el endpoint ya está sirviendo en ese punto, `4.1` captura el error, avisa y deja `inference_table_name = None` en lugar de abortar el notebook.
19. **Front con proxy propio:** el navegador no puede llamar a Databricks (sin CORS) y un token en el JS queda expuesto, así que `front/` sirve la interfaz y hace el reenvío desde Node. Con PAT no hay scopes; con OAuth de service principal se pide `all-apis` (el scope que documenta Databricks para tokens de workspace, y el que trae el secreto que inyecta el runtime de Apps). El límite real es el permiso `CAN QUERY` sobre el endpoint, no el scope.
20. **Interfaz de una sola pregunta, sin historial:** el endpoint no guarda estado de conversación (el `session_id` solo etiqueta el trace), así que la UI muestra una pregunta y una respuesta que se reemplaza. Se descartó la UI tipo chat y el `custom_inputs.session_id` para no simular un hilo inexistente.
21. **Paleta oscura con naranja de Git:** fondo gris oscuro `#1f2227`, superficies `#272b31` y `#f05033` como color principal, para alinear la interfaz con la identidad de Git sin volver al negro del editor.
22. **El front se despliega como Databricks App, no en Vercel/Netlify:** el límite de 60 s de las funciones síncronas de Netlify no aguanta el cold start de ~1 min del endpoint, y Vercel obliga a reescribir el proxy como handler y a mover el rate limit a un KV. Una app corre dentro del workspace, mantiene el proceso vivo (el rate limit en memoria sigue sirviendo), comparte origen con su propia API y no necesita ningún secreto: el runtime inyecta las credenciales del service principal y el proxy las canjea por un token OAuth. Costo: límites de Free Edition (3 apps, auto-stop a las 24 h) y que el tráfico queda atribuido al service principal de la app, no al usuario.

---

## 10. Problemas encontrados y soluciones

| Problema | Causa | Solución |
|---|---|---|
| Rutas y ejemplos de teléfonos | Material original de otro curso | Dataset y contenido reemplazados por Git |
| Faltaba `Includes/` | `%run ../Includes/Lab_Setup` no resolvía | Se creó `Includes/` y se movió `Lab_Setup.ipynb` |
| `Lab_Setup_02` inexistente | Referencia rota en `2.3` | Se cambió a `../Includes/Lab_Setup` |
| `ai_parse_document` no aplicaba | El dataset es `.md`/`.txt`/`.csv`, no PDFs | Decodificación UTF-8 directa; CSV a markdown con `ai_query` |
| SQL fallaba con el schema | El nombre `git-assistnat-agent` tiene guiones | Backticks en todos los identificadores SQL |
| Tablas `raw/*.csv` inexistentes | Se arrastraban del dataset anterior | Se eliminaron `create_agent_tables` y `create_batch_tables` |
| Descarga S3 redundante | El dataset ya estaba en el volumen | Se eliminó `download_dataset` y el parámetro `uri` |
| Modelo/índice con nombres de teléfonos | Restos del curso | Renombrados a `git_agent` y `git_vs_index` |
| Trace de evaluación sin datos de la fila | `ResponsesAgent` se auto-traza y MLflow no envolvía el wrapper | `@mlflow.trace` explícito en `predict_wrapper` y `challenger_predict_wrapper` |
| Scorers de recuperación en null | El agente no siempre emite un span `RETRIEVER` | Consulta de referencia a `git_vs_index` antes de cada llamada |
| `models:/...@challenger` no resolvía | `2.4` nunca registraba el alias | Alias registrado en `3.1` apuntando a la versión más nueva |
| Extracción de respuesta con `TypeError` | `predict()` devuelve un objeto pydantic, no un dict | `extract_response_text()` tolera dict y pydantic |
| Referencias de teléfonos en Fase 4 | Material original del curso (`dphone_endpoint`, `dphone_agent`, `customer_support_tickets`) | Renombrados a `git_agent_endpoint`, `git_agent`, preguntas Git inline |
| `Lab_Setup_04` inexistente | El material original traía un setup propio de la fase 4 | `%run ../Includes/Lab_Setup` y `project` en ambos notebooks |
| Endpoint no re-ejecutable | `create_and_wait` falla si el endpoint ya existe | `get` + `update_config_and_wait`, o `create_and_wait` si no existe |
| Inference table inexistente | El curso asumía `dphone_inference_payload` ya creada | Inference tables habilitadas por API sobre el endpoint |
| `InvalidParameterValue: Legacy inference tables have been deprecated` | `auto_capture_config` ya no admite `enabled=true` | Se reemplazó por AI Gateway (`put_ai_gateway` + `AiGatewayInferenceTableConfig`) |
| `status_code` comparado como string | Tipo de columna distinto entre payloads | Cast explícito a string antes de comparar con `"200"` |
| Tokens con valores nulos | `tiktoken` falla con `None` | `fillna("")` en los pandas UDF |
| `drop` de metadatos con nombres de otra variante de inference table | El curso asumía las columnas de una sola variante | Se descartan solo las columnas presentes en la tabla real |
| `display` de la inference table antes de que exista | El endpoint todavía no había registrado tráfico | Guarda con `spark.catalog.tableExists` y mensaje de espera |
| `NotFound: Inference table is not currently supported for this endpoint type in this workspace` | El workspace no habilita inference tables para endpoints de agente | `4.1` captura el error y sigue; el endpoint responde pero `4.2` no tiene payloads |
| Front web bloqueado por CORS y token expuesto | Databricks no habilita CORS y el token quedaría en el JS | Proxy Node: el navegador habla con el proxy y el token vive en `front/.env` |

---

## 11. Estado actual y próximos pasos

### Completado

- [x] Estructura de proyecto y `Lab_Setup`.
- [x] Pipeline Bronze → Silver → Gold.
- [x] Índice `git_vs_index` y pruebas de búsqueda.
- [x] Funciones UC (`search_git_docs`, `get_current_user`, `build_reference`).
- [x] Agente tool-calling `git_agent` con registro y despliegue configurados.
- [x] Cierre de Fase 3: evaluación con `mlflow.genai.evaluate` y guidelines de Git.
- [x] `README.md` actualizado con arquitectura, dataset y guía de ejecución.
- [x] Fase 4 implementada: `4.1` (endpoint + inference table) y `4.2` (monitoreo en streaming).
- [x] Endpoint `git_agent_endpoint` desplegado y respondiendo consultas de Git vía `ai_query`.
- [x] Front de consumo (`front/`) con proxy Node, `.env` para el token y verificación local con un mock.

### Pendiente

- [ ] Captura de payloads: este workspace rechaza inference tables para endpoints de agente, así que `4.2` no tiene datos. Requiere otro workspace o una tabla de payloads propia.
- [ ] Correr el front contra el endpoint real con un token válido y documentar la evidencia.
- [ ] Ejecución end-to-end documentada con evidencias (capturas/tablas).
- [ ] Entrega final.

---

## 12. Evidencia de commits

| Commit | Fecha | Descripción |
|---|---|---|
| `99d31c8` | 2026-12-03 | Notebook de evaluación 3.1: trace, span de recuperación, alias `challenger` |
| `c404a78` | 2026-11-19 | Fix de errores tras pruebas en Databricks |
| `c6535aa` | 2026-11-19 | Refactor del agente Git: modelo, evaluación y tool-calling |
| `ba0dc96` | 2026-11-19 | Guías de Git: SSH, tags, PRs, conflictos, seguridad, stash, aliases |
| `a55df52` | 2026-11-19 | Guías de Git y troubleshooting |
