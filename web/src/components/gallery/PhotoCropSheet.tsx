import { useEffect, useMemo, useState } from 'react'
import { Crop, LoaderCircle, RotateCw, Undo2 } from 'lucide-react'
import { Button, InlineNotice, Modal } from '../ui'
import { E6ComparePreview } from '../E6ComparePreview'
import { CropDialog } from '../CropDialog'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { normalizeCropRect } from '../../lib/crop'
import type { ConfigPreviewResult, MediaDetail, PhotoPreset, PhotoPresetCrop, PhotoPresetRecipe, PhotoPresetResponse } from '../../lib/types'

type Rotation = 0 | 90 | 180 | 270

/**
 * Deliberately a photo-level editor: a crop travels with the photo on future
 * exports and is not bound to whichever device happened to open it. Nothing
 * is saved until the user confirms; the original file is never overwritten.
 */
export default function PhotoCropSheet({ assetId, editable, initialOrientation, onClose, onSaved }: {
  assetId: string
  editable: boolean
  initialOrientation: Rotation
  onClose: () => void
  onSaved: () => void
}) {
  const toast = useToast()
  const [photo, setPhoto] = useState<MediaDetail | null>(null)
  const [preset, setPreset] = useState<PhotoPreset | null>(null)
  const [preview, setPreview] = useState<ConfigPreviewResult | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [cropOpen, setCropOpen] = useState(false)
  const [busy, setBusy] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [crop, setCrop] = useState<PhotoPresetCrop | null>(null)
  const [rotate, setRotate] = useState<Rotation>(0)
  const [flipH, setFlipH] = useState(false)
  const [flipV, setFlipV] = useState(false)
  const [orientation, setOrientation] = useState<Rotation>(initialOrientation)
  const [key, setKey] = useState(0)
  const savedRecipe = preset?.recipe
  const hasCrop = !!crop && (crop.x > 0.000001 || crop.y > 0.000001 || crop.w < 0.999999 || crop.h < 0.999999)
  const changed = hasCrop || rotate !== 0 || flipH || flipV
  const recipeChanged = changed || (!!savedRecipe && (savedRecipe.edit.crop || null) !== null)

  useEffect(() => {
    let alive = true
    const ac = new AbortController()
    Promise.all([
      api.get<MediaDetail>(`/media/${assetId}`, { signal: ac.signal }),
      api.get<PhotoPresetResponse>(`/media/${assetId}/photo-preset`, { signal: ac.signal }),
    ]).then(([detail, saved]) => {
      if (!alive) return
      const recipe = saved.preset?.recipe
      const rawRotation = recipe?.edit.rotate
      setPhoto(detail)
      setPreset(saved.preset ?? null)
      setCrop(normalizeCropRect(recipe?.edit.crop))
      setRotate(rawRotation === 90 || rawRotation === 180 || rawRotation === 270 ? rawRotation : 0)
      setFlipH(!!recipe?.edit.flip_h)
      setFlipV(!!recipe?.edit.flip_v)
      setOrientation(recipe?.orientation_deg === 0 || recipe?.orientation_deg === 180 || recipe?.orientation_deg === 90 || recipe?.orientation_deg === 270 ? recipe.orientation_deg : initialOrientation)
    }).catch((err) => { if (alive) setError(errorMessage(err)) }).finally(() => { if (alive) setBusy(false) })
    return () => { alive = false; ac.abort() }
  }, [assetId, initialOrientation])

  const params = useMemo(() => ({ crop, rotate, flip_h: flipH, flip_v: flipV, orientation }), [crop, rotate, flipH, flipV, orientation])
  useEffect(() => {
    if (!photo) return
    const ac = new AbortController()
    setBusy(true)
    setPreviewError(null)
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.post<ConfigPreviewResult>(`/media/${assetId}/photo-crop-preview`, {
          asset_id: assetId, edit: params, include_original: false, draft: true,
        }, { signal: ac.signal })
        if (!ac.signal.aborted) setPreview(res)
      } catch (err) {
        if (!ac.signal.aborted) setPreviewError(errorMessage(err))
      } finally {
        if (!ac.signal.aborted) setBusy(false)
      }
    }, 200)
    return () => { window.clearTimeout(timer); ac.abort() }
  }, [assetId, photo, params, orientation, savedRecipe])

  async function save() {
    if (!photo || !editable || saving || (!recipeChanged && !hasCrop)) return
    if (savedRecipe && savedRecipe.orientation_deg !== initialOrientation && changed) {
      setError('这张照片已有另一种屏幕方向的裁切，无法直接覆盖。请先恢复原图，或使用对应摆放方向的设备。')
      return
    }
    const fallback: PhotoPresetRecipe = {
      orientation_deg: initialOrientation, dither: 'floyd_steinberg', strength: 1, palette_id: 'e6_default', auto_enhance: true,
      template_params: { fit_mode: 'contain', matte_color: 'paper' },
      edit: { brightness: 0, contrast: 0, saturation: 0, sharpness: 0 },
    }
    const next = savedRecipe || fallback
    setSaving(true)
    setError(null)
    try {
      const res = await api.put<{ preset: PhotoPreset }>(`/media/${assetId}/photo-preset`, {
        name: preset?.name || '照片构图', note: preset?.note || '', expected_version: preset?.version,
        recipe: { ...next, orientation_deg: changed ? orientation : next.orientation_deg, edit: changed ? { ...next.edit, crop, rotate, flip_h: flipH, flip_v: flipV } : { ...next.edit, crop: null } },
      })
      setPreset(res.preset)
      toast.success(changed ? '裁切已保存' : '裁切已清除', changed ? '原图保留，后续用同一账号添加这张照片时会沿用新构图。' : '现在采用完整的原图构图。')
      setKey((v) => v + 1)
      onSaved()
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally { setSaving(false) }
  }

  const valid = !!photo && !!photo.width && !!photo.height
  const portrait = !!preview && !!preview.preview_height && !!preview.preview_width && preview.preview_height > preview.preview_width
  return (
    <Modal open onClose={onClose} size="xl" title="自由裁切" description="只改变成片构图，保留原图。" dismissible={!cropOpen}>
      <div className="flex flex-col gap-3">
        {error ? <InlineNotice tone="warn">{error}</InlineNotice> : null}
        {previewError ? <InlineNotice tone="warn">{previewError}</InlineNotice> : null}
        {!photo && busy ? <div className="flex h-48 items-center justify-center"><LoaderCircle className="size-5 animate-spin" aria-hidden="true" /></div> : null}
        {valid ? <E6ComparePreview key={key} previewDataUrl={preview?.preview_data_url} originalDataUrl={photo?.original_url} loading={busy} portrait={portrait} defaultMode="e6" /> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" disabled={!photo || !editable || !valid} onClick={() => setCropOpen(true)}><Crop className="size-4" aria-hidden="true" />选择裁切</Button>
          <Button size="sm" variant="secondary" disabled={!photo || !editable || busy} onClick={() => setRotate((v) => ((v + 90) % 360) as Rotation)}><RotateCw className="size-4" aria-hidden="true" />顺时针转正</Button>
          <Button size="sm" variant="secondary" disabled={!photo || !editable || busy || (!changed && !hasCrop)} onClick={() => { setCrop(null); setRotate(0); setFlipH(false); setFlipV(false) }}><Undo2 className="size-4" aria-hidden="true" />恢复原图</Button>
          <Button size="sm" variant="primary" loading={saving} disabled={!photo || !editable || busy || (!changed && !hasCrop)} onClick={() => void save()}>保存裁切</Button>
        </div>
        <p className="text-xs text-muted">只更新这张照片的成片构图，不修改原图。保存后，下次用同一账号的网页或 App 添加这张照片时，会沿用构图。</p>
      </div>
      {cropOpen && photo && photo.width && photo.height && <CropDialog src={photo.original_url} width={photo.width} height={photo.height} initialCrop={crop} rotate={rotate} flipH={flipH} flipV={flipV} onCancel={() => setCropOpen(false)} onApply={(next, aspectKey) => { setCrop(next); if (aspectKey === '5:3' || aspectKey === '16:9') setOrientation(0); if (aspectKey === '3:5') setOrientation(90); setCropOpen(false) }} />}
    </Modal>
  )
}
