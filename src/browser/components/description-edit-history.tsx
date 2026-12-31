import {
  memo,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { useGitHubReady, type DescriptionVersion } from "../contexts/github";
import { queries } from "../lib/queries";
import { hashText } from "../lib/file-diff";
import { useSnippetDiffOptions } from "../lib/pierre";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { TimeAgo } from "../ui/time-ago";

const DIFF_STYLE = { "--diffs-font-size": "0.8125rem" } as CSSProperties;

/** "Edited" link for the PR description, opening its version history. Each
 *  version opens a diff against the one before it. Renders nothing until the
 *  history loads and shows at least one edit. */
export const DescriptionEditedButton = memo(function DescriptionEditedButton({
  owner,
  repo,
  number,
  htmlUrl,
}: {
  owner: string;
  repo: string;
  number: number;
  htmlUrl: string;
}) {
  const { ready } = useGitHubReady();
  const queryClient = useQueryClient();
  const { data } = useQuery({
    ...queries.pullRequestDescriptionEdits(owner, repo, number),
    enabled: ready,
  });
  const [listOpen, setListOpen] = useState(false);
  const [selected, setSelected] = useState<DescriptionVersion | null>(null);

  if (!data) return null;
  const { versions, truncated } = data;
  const editCount = versions.filter((v) => !v.isOriginal).length;
  if (editCount === 0) return null;

  // Start loading both sides of a diff on hover so the dialog opens filled.
  const prefetch = (version: DescriptionVersion) => {
    for (const id of [version.id, version.previousId]) {
      if (id)
        void queryClient.prefetchQuery(queries.descriptionVersionBody(id));
    }
  };

  return (
    <span className="text-muted-foreground">
      ·{" "}
      <Popover open={listOpen} onOpenChange={setListOpen}>
        <PopoverTrigger asChild>
          <button type="button" className="hover:underline">
            Edited
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto min-w-64 p-0">
          <div className="px-3 py-2 text-xs font-medium text-muted-foreground border-b border-border">
            Edited {editCount}
            {truncated ? "+" : ""} {editCount === 1 ? "time" : "times"}
          </div>
          <ul className="max-h-80 overflow-y-auto py-1">
            {versions.map((version) => {
              // Diffable when we know what it replaced: nothing for the
              // original post, otherwise the previous version.
              const diffable =
                version.isOriginal || version.previousId !== null;
              return (
                <li key={version.id}>
                  <button
                    type="button"
                    disabled={!diffable}
                    onPointerEnter={
                      diffable ? () => prefetch(version) : undefined
                    }
                    onFocus={diffable ? () => prefetch(version) : undefined}
                    onClick={() => {
                      setListOpen(false);
                      setSelected(version);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-left hover:bg-muted focus-visible:bg-muted outline-none disabled:cursor-default disabled:hover:bg-transparent"
                  >
                    <VersionAuthor version={version} />
                    <span className="text-muted-foreground">
                      {version.isOriginal ? "created" : "edited"}
                      {version.deleted && (
                        <span className="italic"> (content deleted)</span>
                      )}
                    </span>
                    <TimeAgo
                      date={new Date(version.editedAt)}
                      className="ml-auto pl-3 text-muted-foreground"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
          {truncated && (
            <a
              href={htmlUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="block px-3 py-2 text-xs text-muted-foreground border-t border-border hover:underline"
            >
              Older edits on GitHub
            </a>
          )}
        </PopoverContent>
      </Popover>
      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <DialogContent className="sm:max-w-4xl">
          {selected && <VersionDiffBody version={selected} />}
        </DialogContent>
      </Dialog>
    </span>
  );
});

function VersionAuthor({ version }: { version: DescriptionVersion }) {
  if (!version.editor) {
    return <span className="font-medium text-muted-foreground">ghost</span>;
  }
  return (
    <>
      <img
        src={version.editor.avatarUrl}
        alt=""
        className="w-5 h-5 rounded-full"
      />
      <span className="font-medium text-foreground">
        {version.editor.login}
      </span>
    </>
  );
}

function VersionDiffBody({ version }: { version: DescriptionVersion }) {
  const after = useQuery(queries.descriptionVersionBody(version.id));
  const previousId = version.isOriginal ? null : version.previousId;
  const before = useQuery({
    ...queries.descriptionVersionBody(previousId ?? ""),
    enabled: previousId !== null,
  });

  let content: ReactNode;
  if (after.isError || before.isError) {
    content = (
      <p className="text-sm text-destructive">Failed to load this version.</p>
    );
  } else if (after.isPending || (previousId !== null && before.isPending)) {
    content = (
      <div className="space-y-2">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  } else if (after.data === null || (previousId !== null && !before.data)) {
    content = (
      <p className="text-sm text-muted-foreground italic">
        {after.data === null
          ? "This version was deleted from the edit history."
          : "The previous version was deleted from the edit history."}
      </p>
    );
  } else {
    content = (
      <DescriptionDiff
        before={previousId === null ? "" : (before.data ?? "")}
        after={after.data}
      />
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">
          {version.editor?.login ?? "ghost"}{" "}
          {version.isOriginal ? "created" : "edited"} the description
        </DialogTitle>
        <DialogDescription>
          <TimeAgo date={new Date(version.editedAt)} />
        </DialogDescription>
      </DialogHeader>
      {content}
    </>
  );
}

const DescriptionDiff = memo(function DescriptionDiff({
  before,
  after,
}: {
  before: string;
  after: string;
}) {
  const snippetOptions = useSnippetDiffOptions();
  // Prose reads better wrapped than scrolled sideways.
  const options = useMemo(
    () => ({ ...snippetOptions, overflow: "wrap" as const }),
    [snippetOptions]
  );
  // Pierre compares the diff by reference, so build it once per input.
  const fileDiff = useMemo(() => {
    const file = (text: string) => {
      // A trailing newline is invisible in a description; without one every
      // version would show "No newline at end of file".
      const contents = text === "" || text.endsWith("\n") ? text : `${text}\n`;
      return {
        name: "description.md",
        contents,
        cacheKey: `description:${hashText(contents)}`,
      };
    };
    return parseDiffFromFile(file(before), file(after));
  }, [before, after]);

  if (fileDiff.hunks.length === 0) {
    return (
      <p className="text-sm text-muted-foreground italic">
        No changes to the text.
      </p>
    );
  }
  return (
    <div className="border border-border rounded-md overflow-hidden min-w-0">
      <FileDiff fileDiff={fileDiff} options={options} style={DIFF_STYLE} />
    </div>
  );
});
