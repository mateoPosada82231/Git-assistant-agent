# Databricks notebook source
# /// script
# [tool.databricks.environment]
# environment_version = "6"
# ///
# MAGIC %md
# MAGIC # Phase 4 — AI Model Deployment
# MAGIC
# MAGIC Deploys the latest registered version of the Git assistant agent to a dedicated
# MAGIC Model Serving endpoint and enables inference table logging so the requests and
# MAGIC responses can be monitored in `4.2- Online Monitoring`.

# COMMAND ----------

# MAGIC %run ../Includes/Lab_Setup

# COMMAND ----------

# MAGIC %md
# MAGIC ## Resolve the model to deploy
# MAGIC `2.4- driver (git_agent).py` registers the agent in Unity Catalog as `git_agent`.
# MAGIC We deploy the newest registered version instead of hardcoding a version number.

# COMMAND ----------

from mlflow.tracking import MlflowClient

model_fullname = f"{project.catalog}.{project.schema}.git_agent"

mlflow_client = MlflowClient()
model_versions = mlflow_client.search_model_versions(f"name='{model_fullname}'")

if not model_versions:
    raise ValueError(f"No registered versions found for {model_fullname}. Run 2.4 first.")

latest_model_version = max(int(version.version) for version in model_versions)

print(f"Model: {model_fullname}")
print(f"Latest registered version: {latest_model_version}")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Create the serving endpoint
# MAGIC The endpoint uses `scale_to_zero_enabled` to reduce cost when idle. Inference tables
# MAGIC are enabled through AI Gateway, which writes a payload table named
# MAGIC `<table_name_prefix>_payload` in the project schema. The legacy `auto_capture_config`
# MAGIC is rejected by the platform (`Legacy inference tables have been deprecated`).

# COMMAND ----------

from datetime import timedelta

from databricks.sdk import WorkspaceClient
from databricks.sdk.errors import ResourceDoesNotExist
from databricks.sdk.service.serving import (
    AiGatewayInferenceTableConfig,
    EndpointCoreConfigInput,
    ServedEntityInput,
)

serving_endpoint_name = "git_agent_endpoint"

served_entities = [
    ServedEntityInput(
        entity_name=model_fullname,
        entity_version=str(latest_model_version),
        scale_to_zero_enabled=True,
        workload_size="Small",
    )
]

w = WorkspaceClient()

try:
    w.serving_endpoints.get(serving_endpoint_name)
    print(f"Updating existing endpoint: {serving_endpoint_name}")
    w.serving_endpoints.update_config_and_wait(
        name=serving_endpoint_name,
        served_entities=served_entities,
        timeout=timedelta(minutes=40),
    )
except ResourceDoesNotExist:
    print(f"Creating endpoint: {serving_endpoint_name}")
    w.serving_endpoints.create_and_wait(
        name=serving_endpoint_name,
        config=EndpointCoreConfigInput(
            name=serving_endpoint_name,
            served_entities=served_entities,
        ),
        timeout=timedelta(minutes=40),
    )

# Inference tables can only be enabled once the endpoint exists. Running this after the
# endpoint is ready also makes the notebook safe to re-run.
#
# Not every workspace supports payload logging for agent endpoints: some reject the call
# with `NotFound: Inference table is not currently supported for this endpoint type`. The
# endpoint itself is already serving at that point, so the failure must not abort the
# notebook; it only leaves `4.2` without data.
inference_table_name = f"{project.catalog}.{project.schema}.{serving_endpoint_name}_payload"

try:
    w.serving_endpoints.put_ai_gateway(
        name=serving_endpoint_name,
        inference_table_config=AiGatewayInferenceTableConfig(
            catalog_name=project.catalog,
            schema_name=project.schema,
            table_name_prefix=serving_endpoint_name,
            enabled=True,
        ),
    )
    print(f"Inference payload table enabled: {inference_table_name}")
except Exception as error:
    inference_table_name = None
    print(
        "WARNING: this workspace does not accept inference tables for the agent endpoint "
        f"({type(error).__name__}: {error}).\n"
        f"The endpoint '{serving_endpoint_name}' is still usable, but it will not log "
        "payloads and `4.2- Online Monitoring` will have no data to read."
    )

print(f"Serving {model_fullname} (v{latest_model_version}) at '{serving_endpoint_name}'")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Query the deployed agent
# MAGIC The project has no external ticketing system, so this notebook uses a small set of
# MAGIC example Git questions as the incoming requests. Real traffic would come from the
# MAGIC application that calls the endpoint.
# MAGIC
# MAGIC The request goes through the Responses client instead of `ai_query`. The agent answers with
# MAGIC the OpenAI Responses shape (tool calls plus the final message), and `ai_query` parses that
# MAGIC shape with its own rules, which reject this response with
# MAGIC `Invalid response format in ResponseAgent remote response`. The Responses client is the
# MAGIC documented way to query a `ResponsesAgent` and the same path the application uses.

# COMMAND ----------

# MAGIC %pip install databricks-openai
# MAGIC
# MAGIC # The `databricks` namespace package was imported earlier in this session, so its
# MAGIC # search path must be refreshed for subpackages installed above to be importable.
# MAGIC import importlib, pkgutil, sys
# MAGIC
# MAGIC _databricks = sys.modules.get("databricks")
# MAGIC if _databricks is not None:
# MAGIC     _databricks.__path__ = list(pkgutil.extend_path(_databricks.__path__, "databricks"))
# MAGIC importlib.invalidate_caches()
# MAGIC
# MAGIC from databricks_openai import DatabricksOpenAI
# MAGIC
# MAGIC questions = [
# MAGIC     "How do I resolve a merge conflict?",
# MAGIC     "How do I undo the last commit but keep the changes?",
# MAGIC     "What is the difference between git merge and git rebase?",
# MAGIC ]
# MAGIC
# MAGIC client = DatabricksOpenAI()
# MAGIC
# MAGIC rows = []
# MAGIC for question in questions:
# MAGIC     response = client.responses.create(
# MAGIC         model=serving_endpoint_name,
# MAGIC         input=[{"role": "user", "content": question}],
# MAGIC     )
# MAGIC     rows.append((question, response.output_text))
# MAGIC
# MAGIC display(spark.createDataFrame(rows, "question string, answer string"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Inspect the logged requests
# MAGIC Inference tables are created after the first request reaches the endpoint, and log
# MAGIC delivery can take up to an hour. Run the cell below after the queries above have
# MAGIC been logged.

# COMMAND ----------

if inference_table_name is None:
    print(
        "Payload logging is disabled for this endpoint in this workspace, so there is "
        "nothing to inspect. The agent itself is reachable through the endpoint."
    )
elif spark.catalog.tableExists(inference_table_name):
    display(spark.table(inference_table_name))
else:
    print(
        f"{inference_table_name} does not exist yet. Send a request to "
        f"'{serving_endpoint_name}' and wait for the logs, then run this cell again."
    )