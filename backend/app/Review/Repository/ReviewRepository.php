<?php

namespace App\Review\Repository;

use App\Models\Report;
use App\Models\Review;
use App\Models\User;
use App\Report\Support\ReportStatus;
use App\Report\Support\ReportTargetType;
use App\Review\DTOs\Requests\ModerationQueueQuery;
use App\Review\InterfaceRepository\ReviewRepositoryInterface;
use App\Support\LikePattern;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Collection;
use Illuminate\Pagination\LengthAwarePaginator;

class ReviewRepository implements ReviewRepositoryInterface
{
    public function paginateForModeration(ModerationQueueQuery $query): LengthAwarePaginator
    {
        $reviews = Review::query()->with(['user', 'reports']);

        $this->withModerationStatus($reviews, $query->status);

        return $reviews
            ->when($query->userId !== null, fn (Builder $builder) => $builder->where('user_id', $query->userId))
            ->when($query->tmdbId !== null, fn (Builder $builder) => $builder->where('tmdb_id', $query->tmdbId))
            ->when($query->mediaType !== null, fn (Builder $builder) => $builder->where('media_type', $query->mediaType))
            ->when($query->search !== '', function (Builder $builder) use ($query) {
                $pattern = LikePattern::contains(mb_strtolower($query->search));
                $builder->where(fn (Builder $match) => $match
                    ->whereRaw("LOWER(content) LIKE ? ESCAPE '!'", [$pattern])
                    ->orWhereHas('user', fn (Builder $author) => $author
                        ->whereRaw("LOWER(name) LIKE ? ESCAPE '!'", [$pattern])
                        ->orWhereRaw("LOWER(username) LIKE ? ESCAPE '!'", [$pattern])));
            })
            ->when($query->sentiment !== null, fn (Builder $builder) => $builder->where('sentiment', $query->sentiment))
            ->when($query->reason !== null, function (Builder $builder) use ($query) {
                $reason = $query->reason;

                if ($reason === 'awaiting classification') {
                    $builder->whereNull('moderation_labels');
                } elseif (in_array($reason, ['offensive language', 'spoiler', 'spam'], true)) {
                    $builder->whereJsonContains('moderation_labels', $reason);
                } else {
                    $builder->whereHas('reports', fn (Builder $reports) => $reports->where('reason', $reason));
                }
            })
            ->latest()
            ->orderByDesc('id')
            ->paginate($query->perPage, ['*'], 'page', $query->page);
    }

    public function moderationTotals(): array
    {
        $sentiment = $this->standing(Review::query())
            ->whereNotNull('sentiment')
            ->selectRaw('sentiment, count(*) as total')
            ->groupBy('sentiment')
            ->pluck('total', 'sentiment');

        return [
            'pending' => $this->withModerationStatus(Review::query(), 'pending')->count(),
            'approved' => $this->withModerationStatus(Review::query(), 'approved')->count(),
            'flagged' => $this->withModerationStatus(Review::query(), 'flagged')->count(),
            'removed' => $this->withModerationStatus(Review::query(), 'removed')->count(),
            'sentiment' => [
                'positive' => (int) ($sentiment['positive'] ?? 0),
                'neutral' => (int) ($sentiment['neutral'] ?? 0),
                'negative' => (int) ($sentiment['negative'] ?? 0),
            ],
        ];
    }

    public function findMany(array $ids): Collection
    {
        return Review::query()->whereKey($ids)->get()->keyBy('id');
    }

    public function lockForUpdate(Review $review): Review
    {
        return Review::query()->whereKey($review->getKey())->lockForUpdate()->firstOrFail();
    }

    public function openReportsCount(Review $review): int
    {
        return $review->reports()->open()->count();
    }

    public function helpfulVotesCount(Review $review): int
    {
        return $review->votes()->count();
    }

    public function authorModerationActivity(int $userId): array
    {
        $own = Review::query()->where('user_id', $userId);
        $counts = (clone $own)
            ->selectRaw("coalesce(sum(case when content is not null and content != '' then 1 else 0 end), 0) as with_text, coalesce(sum(case when removed_at is not null then 1 else 0 end), 0) as removed")
            ->toBase()
            ->first();

        return [
            'reviews_with_text' => (int) $counts->with_text,
            'removed_reviews' => (int) $counts->removed,
            'open_reports' => Report::query()->open()
                ->where('target_type', ReportTargetType::Review)
                ->whereIn('target_id', $own->select('id'))
                ->count(),
        ];
    }

    public function markApproved(Review $review): Review
    {
        $review->update(['is_approved' => true]);

        return $review;
    }

    public function clearText(Review $review): Review
    {
        if ($review->removed_at !== null) {
            return $review;
        }

        // With no text left there is nothing to moderate, the same as a plain star rating.
        $review->votes()->delete();
        $review->update(['content' => null, 'sentiment' => null, 'moderation_labels' => null, 'has_spoilers' => false, 'is_approved' => true, 'removed_at' => now()]);

        return $review;
    }

    public function setSpoilers(Review $review, bool $hasSpoilers): Review
    {
        $review->update(['has_spoilers' => $hasSpoilers]);

        return $review;
    }

    public function delete(Review $review): void
    {
        $review->reports()->delete();
        $review->delete();
    }

    public function countsForUser(User $user): array
    {
        $counts = Review::query()
            ->where('user_id', $user->id)
            ->selectRaw("sum(case when content is not null and content != '' then 1 else 0 end) as with_text")
            ->selectRaw('sum(case when rating is not null then 1 else 0 end) as rated')
            ->toBase()
            ->first();

        return ['reviews_with_text' => (int) $counts->with_text, 'ratings' => (int) $counts->rated];
    }

    /**
     * @param  Builder<Review>  $query
     * @return Builder<Review>
     */
    private function withModerationStatus(Builder $query, string $status): Builder
    {
        return match ($status) {
            'removed' => $query->whereNotNull('removed_at'),
            'flagged' => $this->flagged($query),
            'approved' => $this->standing($query)->where('is_approved', true)->whereDoesntHave('reports', $this->open(...)),
            default => $this->standing($query)->where('is_approved', false)->whereDoesntHave('reports', $this->open(...)),
        };
    }

    /**
     * Reviews with text that no moderator has removed.
     *
     * @param  Builder<Review>  $query
     * @return Builder<Review>
     */
    private function standing(Builder $query): Builder
    {
        return $query->whereNotNull('content')->where('content', '!=', '')->whereNull('removed_at');
    }

    /**
     * @param  Builder<Review>  $query
     * @return Builder<Review>
     */
    private function flagged(Builder $query): Builder
    {
        return $this->standing($query)->whereHas('reports', $this->open(...));
    }

    /**
     * @param  Builder<*>  $reports
     */
    private function open(Builder $reports): void
    {
        $reports->where('status', ReportStatus::Open);
    }
}
