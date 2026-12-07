import { memo, useContext } from "react";
import { usePRReviewSelector } from "../../contexts/pr-review";
import type { AnnotationMeta } from "./annotations";
import {
  CommentThread,
  InlineCommentForm,
  PendingCommentItem,
} from "./comments";
import { CommentLayoutContext } from "./viewer-context";

function Composer() {
  const commenting = usePRReviewSelector((s) => s.commentingOnLine);
  if (!commenting) return null;
  return (
    <InlineCommentForm
      key={`${commenting.startLine ?? ""}:${commenting.line}`}
      line={commenting.line}
      startLine={commenting.startLine}
    />
  );
}

function Thread({ threadKey }: { threadKey: string }) {
  const layout = useContext(CommentLayoutContext);
  const focusedCommentId = usePRReviewSelector((s) => s.focusedCommentId);
  const editingCommentId = usePRReviewSelector((s) => s.editingCommentId);
  const replyingToCommentId = usePRReviewSelector((s) => s.replyingToCommentId);
  const comments = layout?.threadsByKey.get(threadKey);
  if (!comments) return null;
  return (
    <CommentThread
      comments={comments}
      focusedCommentId={focusedCommentId}
      editingCommentId={editingCommentId}
      replyingToCommentId={replyingToCommentId}
    />
  );
}

function Pending({ pendingKey }: { pendingKey: string }) {
  const layout = useContext(CommentLayoutContext);
  const focusedId = usePRReviewSelector((s) => s.focusedPendingCommentId);
  const editingId = usePRReviewSelector((s) => s.editingPendingCommentId);
  const comment = layout?.pendingByKey.get(pendingKey);
  if (!comment) return null;
  return (
    <PendingCommentItem
      comment={comment}
      isFocused={focusedId === comment.id}
      isEditing={editingId === comment.id}
    />
  );
}

/** What fills an annotation slot. */
export const AnnotationContent = memo(function AnnotationContent({
  meta,
}: {
  meta: AnnotationMeta;
}) {
  switch (meta.kind) {
    case "composer":
      return <Composer />;
    case "thread":
    case "file-thread":
      return <Thread threadKey={meta.key} />;
    case "pending":
      return <Pending pendingKey={meta.key} />;
  }
});
