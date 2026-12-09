# @asksafe/db-bigquery

Google BigQuery adapter for AskSafe. Every query is first sent as a free **dry run**: BigQuery must report a
`SELECT` and an estimated scan under `maximumBytesBilled` (default 10 GB, also enforced by BigQuery on the job).
Jobs run with a time limit, the dataset as default (queries name tables without project or dataset) and
cancellation.

```yaml
# asksafe.yaml
database: { kind: bigquery, url: "${DATABASE_URL}" } # bigquery://PROJECT/DATASET?location=US
```

Credentials: Application Default Credentials, `GOOGLE_APPLICATION_CREDENTIALS`, or `keyFile=` in the URL. Grant
only BigQuery Data Viewer (dataset) and Job User (project). See [Databases](../../docs/databases.md). License:
Apache-2.0.
