import type { Job } from "../../db/store.js";
import type { LinkReport } from "../../links/job.js";
import { parseJson } from "../../util.js";
import type { RunFilters, StripData } from "../model.js";
import { Alert, dateText, Empty, Ledger, Mark, Part } from "./components.js";
import { Layout, type Shell } from "./layout.js";

export function Strip({ data, oob = false }: { data: StripData; oob?: boolean }) {
  return (
    <section
      class="strip"
      id="strip"
      aria-label="Current state"
      hx-get="/activity/strip"
      hx-trigger="every 30s"
      hx-swap="outerHTML"
      hx-swap-oob={oob ? "true" : undefined}
    >
      {(
        [
          [
            data.tags.requested,
            data.queued,
            "/activity?status=requested",
            "active documents in the local queue",
          ],
          [data.tags.review, data.review, "/", "wait for you"],
          [data.tags.failed, data.failed, "/activity?status=failed", "documents with failed runs"],
        ] as const
      ).map(([title, value, href, note]) => (
        <a class="strip-cell strip-count" href={href} key={title}>
          <span class="label">{title}</span>
          <span class="strip-value">{value}</span>
          <span class="strip-note">{note}</span>
        </a>
      ))}
    </section>
  );
}
const kind = (state: Job["state"]) =>
  state === "done" ? "ok" : state === "failed" ? "fail" : "none";
const stateText = (state: Job["state"]) =>
  ({
    done: "Done",
    failed: "Failed",
    running: "Running",
    queued: "Queued",
    retry_wait: "Waiting to retry",
  })[state];
export function Run({
  job,
  title,
  externalUrl,
  error,
}: {
  job: Job;
  title: string;
  externalUrl: string;
  error?: string;
}) {
  const flag = job.state === "failed";
  const url = `/activity/runs/${job.id}/retry`;
  const accounting = parseJson<
    {
      provider?: string;
      usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
    }[]
  >(job.usage_json, []);
  const tokens = Array.isArray(accounting)
    ? accounting.reduce(
        (total, record) =>
          total +
          (record.usage?.total_tokens ??
            (record.usage?.prompt_tokens ?? 0) + (record.usage?.completion_tokens ?? 0)),
        0,
      )
    : null;
  const links = parseJson<LinkReport | null>(
    job.stage === "links" ? job.response_json : null,
    null,
  );
  const usage = links
    ? `${links.linked} linked, ${links.held} for review`
    : tokens === null || job.stage === "links"
      ? "Not recorded"
      : `${tokens} tokens recorded`;
  return (
    <tbody id={`run-${job.id}`} class={flag ? "run-flag" : undefined}>
      <tr>
        <td class="cell-main">
          {job.stage === "links" ? (
            "Document links"
          ) : (
            <>
              <a href={`${externalUrl}/documents/${job.doc_id}/details`}>{title}</a>
              <small>No. {job.doc_id}</small>
            </>
          )}
        </td>
        <td data-label="Started">{dateText(job.created_at)}</td>
        <td data-label="Attempts">{job.attempts}</td>
        <td data-label="Usage">{usage}</td>
        <td data-label="Outcome" class="outcome">
          <Mark kind={kind(job.state)}>{stateText(job.state)}</Mark>
        </td>
      </tr>
      {(flag || error) && (
        <tr class="reason-row">
          <td colspan={5}>
            <div class="reason">
              <p class="reason-text">
                <b>The run stopped before completion</b>
                {job.last_error ?? "Inspect the current state before retrying."}{" "}
                {job.stage === "links"
                  ? "A retry starts within a minute while the link job is enabled."
                  : "A retry continues from the saved progress."}
              </p>
              {flag && (
                <form
                  class="actions"
                  method="post"
                  action={url}
                  hx-post={url}
                  hx-target={`#run-${job.id}`}
                  hx-swap="outerHTML"
                  hx-disabled-elt={`#run-${job.id} button`}
                >
                  <button class="btn" type="submit">
                    Retry
                  </button>
                  <span class="working">Queuing the run</span>
                </form>
              )}
              {error && <Alert>{error}</Alert>}
            </div>
          </td>
        </tr>
      )}
    </tbody>
  );
}
export function Runs({
  jobs,
  filters,
  titles,
  externalUrl,
}: {
  jobs: Job[];
  filters: RunFilters;
  titles: Map<number, string>;
  externalUrl: string;
}) {
  return (
    <div id="runs">
      {jobs.length ? (
        <Ledger
          headings={["Document", "Started", "Attempts", "Usage", "Outcome"]}
          caption="Up to 200 newest journaled jobs. Provider usage is shown only where recorded."
        >
          {jobs.map((job) => (
            <Run
              key={job.id}
              job={job}
              title={titles.get(job.doc_id) ?? `Document ${job.doc_id}`}
              externalUrl={externalUrl}
            />
          ))}
        </Ledger>
      ) : (
        <Empty
          title={
            filters.status || filters.q ? "No runs match these filters." : "Nothing has run yet."
          }
        >
          {filters.status || filters.q ? (
            <a href="/activity">Clear filters</a>
          ) : (
            <>Tag a document in Paperless to request processing.</>
          )}
        </Empty>
      )}
    </div>
  );
}
export function ActivityPage({
  jobs,
  filters,
  titles,
  shell,
  strip,
}: {
  jobs: Job[];
  filters: RunFilters;
  titles: Map<number, string>;
  shell: Shell;
  strip: StripData;
}) {
  return (
    <Layout
      title="Activity and failures"
      active="activity"
      shell={shell}
      lede="What ran, what usage was recorded, and what stopped. Failed runs can be retried."
    >
      <Strip data={strip} />
      <Part
        id="runs"
        title="Runs"
        wide
        note="One row per durable job. Metadata jobs cover classification and extraction together."
      >
        <form
          class="filters"
          id="run-filters"
          method="get"
          action="/activity/runs"
          hx-get="/activity/runs"
          hx-target="#runs"
          hx-swap="outerHTML"
          hx-trigger="change, input changed delay:300ms from:#f-q, submit"
          hx-push-url="true"
        >
          <fieldset class="filter">
            <legend class="label">Outcome</legend>
            <div class="seg">
              {[
                ["", "All"],
                ["review", "In review"],
                ["done", "Done"],
                ["requested", "Queued and running"],
                ["failed", "Failed"],
              ].map(([value, text]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="status"
                    value={value}
                    checked={filters.status === value}
                  />
                  <span>{text}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div class="filter filter-grow">
            <label class="label" for="f-q">
              Saved title or document number
            </label>
            <input type="search" id="f-q" name="q" value={filters.q} placeholder="Telekom, 1482" />
          </div>
          <button class="btn" type="submit">
            Filter runs
          </button>
        </form>
        <Runs jobs={jobs} filters={filters} titles={titles} externalUrl={shell.externalUrl} />
      </Part>
    </Layout>
  );
}
