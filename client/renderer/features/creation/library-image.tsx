import { DeferredMedia, MediaPreview } from '@/features/media'
import { ImageIcon } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'

export function LibraryImage({ alt, url }: { alt: string; url: string }) {
  const t = useStrings()

  return (
    <DeferredMedia className="absolute inset-0">
      <MediaPreview type="image" url={url}>
        {image =>
          image.src ? (
            <img
              alt={alt}
              className="size-full object-contain transition duration-200 group-hover:scale-[1.02] motion-reduce:transition-none"
              onError={image.onError}
              src={image.src}
            />
          ) : (
            <span
              className="grid h-full place-content-center justify-items-center gap-2 text-xs text-muted"
              role="status"
            >
              <ImageIcon className="size-5" />
              {image.status === 'failed' ? t.creation.imageLoadFailed : url ? t.common.loading : null}
            </span>
          )
        }
      </MediaPreview>
    </DeferredMedia>
  )
}
