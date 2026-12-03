# Databricks notebook source
# /// script
# [tool.databricks.environment]
# environment_version = "6"
# ///
# MAGIC %pip install --quiet --upgrade backoff databricks-openai uv databricks-agents mlflow-skinny[databricks]
# MAGIC dbutils.library.restartPython()

# COMMAND ----------

# MAGIC %run ../Includes/Lab_Setup

# COMMAND ----------

import mlflow

model_name = f"{project.catalog}.{project.schema}.git_agent"
model_version = 1
logged_model_uri = f"models:/{model_name}/{model_version}"

loaded_model = mlflow.pyfunc.load_model(logged_model_uri)

# COMMAND ----------

from databricks_openai import VectorSearchRetrieverTool

# RetrievalRelevance / RetrievalGroundedness / RetrievalSufficiency need a RETRIEVER span
# in the trace. The agent only emits one when it happens to pick the Vector Search tool,
# so we always retrieve from the index created in 1.2 before asking the agent. Both agent
# tools read the same gold_docs_chunked table, so the corpus scored here is the corpus the
# agent answers from. Costs one extra vector search per row.
reference_retriever = VectorSearchRetrieverTool(
    index_name=f"{project.catalog}.{project.schema}.git_vs_index"
)


def get_item_field(item, key, default=None):
    """Read a field from a Responses API item, which may be a dict or a pydantic model."""
    if isinstance(item, dict):
        return item.get(key, default)
    return getattr(item, key, default)


def extract_response_text(response):
    """Return the text of the last assistant message in a Responses API response."""
    for item in reversed(get_item_field(response, "output") or []):
        if get_item_field(item, "type") != "message":
            continue
        for block in get_item_field(item, "content") or []:
            if get_item_field(block, "type") == "output_text":
                return get_item_field(block, "text")

    return None


def run_agent(model, query):
    """Record reference retrieval in the trace, then run the agent and return its text."""
    reference_retriever.execute(query=query)

    model_input = {
        "input": [
            {"role": "user", "content": query}
        ]
    }
    response = model.predict(model_input)

    return extract_response_text(response)


@mlflow.trace
def predict_wrapper(query):
    return run_agent(loaded_model, query)

# COMMAND ----------

predict_wrapper("How do I undo the last commit but keep the changes?")

# COMMAND ----------

eval_dataset = [
    {
        "inputs": {'query': 'How do I resolve a merge conflict?'},
        "expectations": None
    },
    {
        "inputs": {'query': 'What is the difference between git merge and git rebase?'},
        "expectations": None
    }
]

# COMMAND ----------

from mlflow.genai.scorers import RelevanceToQuery, RetrievalRelevance, RetrievalGroundedness, Safety

eval_results = mlflow.genai.evaluate(
    predict_fn=predict_wrapper,
    data=eval_dataset,
    scorers=[RelevanceToQuery(), RetrievalRelevance(), RetrievalGroundedness(), Safety()],
)

# COMMAND ----------

eval_dataset_with_facts = [
    {
        "inputs": {'query': 'Which git commands are used to save work temporarily?'},
        "expectations":  {"expected_facts": ["git stash push", "git stash pop"]}
    },
    {
        "inputs": {'query': 'What does git status show?'},
        "expectations": {'expected_response': 'modified files, untracked files, and staged files'}
    }
]

# COMMAND ----------

from mlflow.genai.scorers import Correctness, RetrievalSufficiency

eval_results = mlflow.genai.evaluate(
    data=eval_dataset_with_facts,
    predict_fn=predict_wrapper,
    scorers=[RelevanceToQuery(), RetrievalRelevance(), RetrievalGroundedness(), Safety(),
             Correctness(), RetrievalSufficiency()],
)

# COMMAND ----------

from mlflow.genai.scorers import Guidelines

english_guidelines = Guidelines(
    name="english",
    guidelines=["The response must be in English"]
)

tone_guidelines = Guidelines(
    name="professional_tone",
    guidelines=["""The response must:
                    - maintain formal, respectful, and empathetic tone"
                    - avoid slang, casual expressions, or humor"""]
)

compliance_guidelines = Guidelines(
    name="git_accuracy",
    guidelines=[
        """Accuracy:
        - The response must be based on the provided Git documentation
        - The response must not invent commands or flags that do not exist in Git
        - The response must warn the user before recommending destructive commands""",

        """Safety:
        - The response must never ask for passwords, tokens, or SSH private keys
        - The response must not encourage committing secrets to a repository""",

        """Scope:
        - The response must stay focused on Git and version control topics
        - The response must not answer unrelated questions"""
    ],
    model="databricks:/databricks-gpt-oss-120b"
)

# COMMAND ----------

eval_results = mlflow.genai.evaluate(
    data=eval_dataset_with_facts,
    predict_fn=predict_wrapper,
    scorers=[RelevanceToQuery(), RetrievalRelevance(), RetrievalGroundedness(), Safety(),
             Correctness(), RetrievalSufficiency(),
             english_guidelines, tone_guidelines, compliance_guidelines],
)

# COMMAND ----------

eval_results

# COMMAND ----------

eval_results.result_df

# COMMAND ----------

from mlflow.tracking import MlflowClient

mlflow.set_registry_uri("databricks-uc")
client = MlflowClient()

model_name = f"{project.catalog}.{project.schema}.git_agent"
model_alias = "challenger"

# 2.4 only calls mlflow.register_model, so the "challenger" alias does not exist yet
# and models:/<name>@challenger would fail to resolve. Point it at the newest
# registered version before loading.
registered_versions = client.search_model_versions(f"name='{model_name}'")
challenger_version = max(int(version.version) for version in registered_versions)
client.set_registered_model_alias(model_name, model_alias, str(challenger_version))

logged_model_uri = f"models:/{model_name}@{model_alias}"

challenger_model = mlflow.pyfunc.load_model(logged_model_uri)

# COMMAND ----------

@mlflow.trace
def challenger_predict_wrapper(query):
    return run_agent(challenger_model, query)

challenger_results = mlflow.genai.evaluate(
    predict_fn=challenger_predict_wrapper,
    data=eval_dataset_with_facts,
    scorers=[RelevanceToQuery(), RetrievalRelevance(), RetrievalGroundedness(), Safety(),
             Correctness(), RetrievalSufficiency(),
             english_guidelines, tone_guidelines, compliance_guidelines],
)