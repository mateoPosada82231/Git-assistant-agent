# Git Assistant Agent

Asistente basado en RAG (Retrieval-Augmented Generation) que responde preguntas sobre Git usando un dataset propio de documentación, desplegado sobre Databricks con Unity Catalog, Delta Lake, Vector Search y MLflow.

El proyecto recorre el ciclo completo: ingesta de documentos, pipeline Medallion (Bronze → Silver → Gold), indexación vectorial, funciones de Unity Catalog, agente tool-calling registrado, despliegue en Model Serving con inference tables y monitoreo en línea.

---

## Arquitectura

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

## Estructura del repositorio

```
.
├── Includes/
│   └── Lab_Setup.ipynb              # Configuración común (catálogo, schema, volúmenes)
├── 1- RAG/
│   ├── 1.1A- Data Prep (Bronze).py
│   ├── 1.1B- Data Prep (Silver).py
│   ├── 1.1C- Data Prep (Gold).py
│   └── 1.2- Creating Vector Search.py
├── 2- AI Agents/
│   ├── 2.3- Agents with UC Functions.py
│   ├── 2.4- driver (git_agent).py     # Pruebas, logging, registro y despliegue
│   └── agent.py                       # Implementación del agente (predict / predict_stream)
├── 3- Gen AI Evaluation/
│   └── 3.1- Evaluation Techniques.py
├── 4- Gen AI Deployment/
│   ├── 4.1- AI Model Deployment.py
│   └── 4.2- Online Monitoring.py
├── front/                           # Interfaz de una pregunta + proxy del endpoint
│   ├── public/                      # HTML/CSS/JS sin build step
│   ├── server.js                    # Proxy Node (la credencial vive acá, nunca en el navegador)
│   ├── app.yaml                     # Arranque y health check como Databricks App
│   ├── env.example                  # Plantilla; copiar a .env (gitignored)
│   ├── test/                        # 24 tests con node --test
│   └── README.md
├── dataset/                         # Base de conocimiento (documentación Git)
├── BITACORA.md                      # Bitácora del proyecto
└── README.md
```

---

## Dataset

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

### Índice de documentos

**Guías (`guias/`)**

| Archivo | Tema |
|---|---|
| `01_comandos_fundamentales.md` | Comandos básicos: init, clone, add, commit, diff, log, push, pull, fetch |
| `02_buenas_practicas_ramas.md` | Convención de nombres de ramas, comandos, reglas de oro, merge vs rebase |
| `03_convencion_commits.txt` | Conventional Commits: estructura, tipos, reglas, breaking changes |
| `06_configuracion_inicial_y_gitignore.md` | Configuración inicial de Git, .gitignore, patrones, plantillas |
| `07_ssh_y_autenticacion.md` | HTTPS con PAT, SSH con llaves, múltiples cuentas, troubleshooting |
| `08_tags_y_releases.md` | Tags ligeros/anotados, Semantic Versioning, releases en GitHub |
| `09_flujo_colaborativo_y_pull_requests.md` | Fork, PR, code review, merge strategies, branch protection |
| `10_resolucion_conflictos.md` | Conflictos de merge, resolución paso a paso, rebase interactivo |
| `11_seguridad_y_secretos.md` | Prevención, rotación de secretos, BFG, GPG, buenas prácticas |
| `12_git_stash.md` | Guardar trabajo temporal, stash parcial, buenas prácticas |
| `13_aliases_y_productividad.md` | Aliases, productividad, comandos que ahorran tiempo |

**Matrices (`matrices/`)**

| Archivo | Tema |
|---|---|
| `04_recetario_situaciones_git.md` | Recetario de 14 situaciones comunes con comandos exactos |

**Troubleshooting (`troubleshooting/`)**

| Archivo | Tema |
|---|---|
| `05_errores_terminales_y_soluciones.csv` | 15 errores comunes con causa, solución y advertencia |

---

## Requisitos

- Databricks con Unity Catalog habilitado.
- Un volumen `dataset` en el schema `git-assistnat-agent` (catálogo `workspace`).
- Acceso a los endpoints de Foundation Model:
  - `databricks-gpt-oss-20b` (conversión de CSV a markdown),
  - `databricks-gte-large-en` (embeddings),
  - `databricks-gpt-oss-120b` (agente).
- Permisos para crear tablas, volúmenes, funciones UC, índices de Vector Search, modelos en Unity Catalog y endpoints de Model Serving con inference tables.

---

## Cómo ejecutar

1. **`Includes/Lab_Setup.ipynb`**: crea/usa el schema `git-assistnat-agent` y los volúmenes `_cache` y `_checkpoint`.
2. **Fase 1 — RAG** (en orden):
   1. `1.1A- Data Prep (Bronze).py` → `bronze_docs_raw`
   2. `1.1B- Data Prep (Silver).py` → `silver_docs_parsed`
   3. `1.1C- Data Prep (Gold).py` → `gold_docs_chunked`
   4. `1.2- Creating Vector Search.py` → `git_vs_index`
3. **Fase 2 — AI Agents** (requiere el índice ya creado):
   1. `2.3- Agents with UC Functions.py` → funciones UC
   2. `2.4- driver (git_agent).py` → agente, logging, registro y despliegue
4. **Fase 3 — Evaluación** (requiere el agente registrado en 2.4): `3.1- Evaluation Techniques.py` → run de `mlflow.genai.evaluate` con scorers de guidelines y de recuperación.
5. **Fase 4 — Despliegue y monitoreo** (requiere `git_agent` registrado y el índice `git_vs_index`):
   1. `4.1- AI Model Deployment.py` → endpoint `git_agent_endpoint` con inference table y consultas de prueba con `ai_query`.
   2. `4.2- Online Monitoring.py` → tabla `git_agent_processed_inferences` con tokens y toxicidad calculados sobre los payloads registrados (requiere que el workspace permita inference tables para endpoints de agente).

---

## Front de consumo

`front/` es una interfaz de una sola pregunta para consumir `git_agent_endpoint`. Un proxy en
Node sirve el front y guarda la credencial en el servidor: el navegador nunca la ve y no hay
CORS de por medio.

Cada pregunta es independiente. El endpoint es stateless (`session_id` solo etiqueta el trace
de MLflow), así que no hay hilo de conversación: la respuesta nueva reemplaza a la anterior.

```powershell
cd front
Copy-Item env.example .env    # completar DATABRICKS_TOKEN
npm install
npm start                     # http://localhost:3000
```

El token va únicamente en `front/.env` cuando corre local (gitignored). Detalle de variables,
endpoints del proxy y decisiones en [`front/README.md`](front/README.md).

### Despliegue como Databricks App

`front/` también es una Databricks App: `front/app.yaml` le dice al runtime cómo arrancar el
proxy, y el único módulo nuevo es el canje de credenciales. Dentro de la app **no hay token**:
el runtime inyecta `DATABRICKS_HOST`, `PORT` y las credenciales del service principal de la
app, y `server.js` las canjea por un token OAuth (scope `all-apis`) que cachea hasta que
expira. El service principal necesita `CAN QUERY` sobre `git_agent_endpoint`.

Se despliega desde **Databricks Apps → Create app → From Git**, apuntando a este repo con
**Source code path** `front`. Pasos detallados, límites de Free Edition y troubleshooting en
[`front/README.md`](front/README.md#despliegue-como-databricks-app).

Las Databricks Apps **no pueden hacerse públicas**: no hay acceso anónimo ni forma de saltear
el SSO. Todo usuario se autentica contra el workspace, y para que alguien más la abra hay que
darle `CAN USE` sobre la app (o elegir "Anyone in my organization can use" en sus permisos).
No necesita permiso sobre el endpoint ni sobre Unity Catalog: el proxy consulta con la
identidad de la app.

---

## Artefactos generados

| Artefacto | Tipo | Descripción |
|---|---|---|
| `bronze_docs_raw` | Tabla Delta | Documentos binarios ingeridos + `ingestion_time` |
| `silver_docs_parsed` | Tabla Delta | Texto plano (`path`, `plain_text`) |
| `gold_docs_chunked` | Tabla Delta | Chunks (`path`, `chunk`, `id`) |
| `git_vs_index` | Índice Vector Search | Búsqueda semántica/full-text/híbrida sobre los chunks |
| `search_git_docs` | Función UC | Busca chunks de la documentación Git |
| `get_current_user` | Función UC | Devuelve el usuario de la sesión |
| `build_reference` | Función UC (Python) | Arma una referencia corta de un chunk |
| `git_agent` | Modelo UC | Agente tool-calling registrado y desplegable |
| `git_agent_endpoint` | Endpoint de Model Serving | Endpoint dedicado del agente, con scale-to-zero |
| `git_agent_endpoint_payload` | Tabla Delta | Payloads crudos de request/response. No existe en este workspace: el endpoint rechaza inference tables |
| `git_agent_processed_inferences` | Tabla Delta | Inferencias desempaquetadas con conteo de tokens y toxicidad. Queda vacía mientras no haya payloads |

---

## Estado del proyecto

| Fase | Estado |
|---|---|
| 1 — RAG (Bronze → Silver → Gold → Vector Search) | Completada |
| 2 — AI Agents (Funciones UC + agente tool-calling) | Completada |
| 3 — Evaluación (mlflow.genai.evaluate) | Completada |
| 4 — Despliegue y monitoreo (Model Serving + inference tables) | Endpoint desplegado y respondiendo. El workspace rechaza inference tables para endpoints de agente, así que `4.2` queda sin datos. |
| Front de consumo (una pregunta + proxy `front/`) | Implementado; verificado localmente contra un mock |
| Despliegue como Databricks App (`front/app.yaml` + auth por service principal) | Configurado; pendiente confirmar el primer deploy exitoso y el `CAN QUERY` del service principal |

El detalle de decisiones, problemas y evidencias está en [`BITACORA.md`](BITACORA.md).

---

## Notas

- El schema `git-assistnat-agent` contiene guiones, por lo que todo SQL usa backticks:
  ```sql
  ALTER TABLE `workspace`.`git-assistnat-agent`.gold_docs_chunked
  SET TBLPROPERTIES (delta.enableChangeDataFeed = true)
  ```
- Los documentos `.md` y `.txt` se decodifican directamente a UTF-8. Solo el `.csv` se convierte a tabla markdown con `ai_query`.
- El chunking usa `chunk_size = 1500` y `chunk_overlap = 150`, respetando los separadores `== page ==`.
- El endpoint `git_agent_endpoint` registra sus payloads en `git_agent_endpoint_payload`; esa tabla aparece después de la primera request al endpoint.
