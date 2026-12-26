/** Response shapes mirroring the FastAPI routers in backend/app/routers. */

export type Role = 'super_admin' | 'admin' | 'user' | string
export type DeviceRole = 'owner' | 'manager' | 'sender' | 'viewer'

export interface User {
  id: string
  email: string
  display_name: string
  role: Role
  status: string
  quota_bytes: number | null
  timezone: string
  locale: string
  preferences: Record<string, unknown>
  last_login_at: string | null
  created_at: string
}

export interface QuotaState {
  limit_bytes: number
  unlimited: boolean
  used_bytes: number
  reserved_bytes: number
  remaining_bytes: number | null
  percent: number | null
  level: 'normal' | 'warning' | 'critical' | 'full' | string
  thresholds: { warning: number; critical: number; full: number }
  by_category: Record<string, number>
}

export interface MeResponse {
  user: User
  auth_kind: string
  csrf_token: string | null
  quota: QuotaState
  scopes: string[]
}

export interface AuthStatus {
  initialized: boolean
  setup_required: boolean
  registration_mode: 'invite' | 'open' | 'closed' | string
  invite_required: boolean
  app_version: string
}

export interface AuthResponse {
  user: User
  csrf_token: string
  expires_at?: string
  initialized?: boolean
}

export interface MediaAsset {
  id: string
  media_type: 'image' | 'audio' | string
  title: string | null
  story_text: string | null
  location_name: string | null
  tags: string[]
  is_favorite: boolean
  status: 'active' | 'trashed' | 'purged' | string
  source: string
  width: number | null
  height: number | null
  duration_ms: number | null
  original_bytes: number | null
  mime_original: string | null
  original_filename: string | null
  created_at: string
  updated_at: string
  captured_at: string | null
  deleted_at: string | null
  purge_after: string | null
  auto_compressed: boolean
  thumbnail_url: string | null
  /** Smaller uncropped WebP for dense album walls. */
  gallery_url: string | null
  preview_url: string | null
  original_url: string
  content_url: string
  ai_labels: string[]
  ai_caption: string | null
}

export interface VoiceClip {
  id: string
  asset_id: string | null
  title: string
  text: string
  source: string
  status: string
  duration_ms: number | null
  byte_size: number | null
  format: string | null
  sample_rate_hz: number | null
  channels: number | null
  provider: string | null
  error_code: string | null
  created_at: string
  content_url: string | null
}

export interface MediaDetail extends MediaAsset {
  sha256_original: string | null
  compression_meta: Record<string, unknown>
  camera_make: string | null
  camera_model: string | null
  lens: string | null
  exposure: Record<string, unknown>
  gps_lat: number | null
  gps_lng: number | null
  source_device_id: string | null
  source_label: string | null
  source_ref: string | null
  created_by_user_id: string | null
  ai_score: number | null
  ai_narrative: string | null
  has_original_object: boolean
  albums: Array<{ id: string; name: string }>
  voice_clips: VoiceClip[]
}

export interface Page<T> {
  items: T[]
  next_cursor?: string | null
  limit?: number
}

export interface Album {
  id: string
  name: string
  description: string
  cover_asset_id: string | null
  is_system: boolean
  can_edit: boolean
  item_count: number
  created_at: string
  updated_at: string
  cover_url: string | null
  items?: MediaAsset[]
}

export interface TemplateParamProperty {
  type: string
  enum?: string[]
  default?: string | boolean | number
  label?: string
}

export interface TemplateSlotDef {
  key: string
  label: string
  placeholder: string
  multiline?: boolean
  max_length?: number
  default_source?: string
}

export interface TemplateDef {
  id: string
  name: string
  subtitle_en?: string
  description: string
  category: string
  accent: string
  layout_icon?: string
  params_schema: {
    type?: string
    properties?: Record<string, TemplateParamProperty>
  }
  slots?: TemplateSlotDef[]
  supports_gallery: boolean
  supports_no_photo?: boolean
}

export interface PaletteInfo {
  id: string
  name: string
  codes: number
  colors: Array<{ name?: string; hex?: string; code?: number; nibble?: number; label?: string } | string>
  note: string
}

export interface StudioPreset {
  id: string
  name: string
  description?: string
  recommended?: boolean
  edit: { brightness?: number; contrast?: number; saturation?: number; sharpness?: number; [key: string]: unknown }
  dither: string
  strength: number
  palette_id?: string
  auto_enhance?: boolean
}

export interface PhotoPresetCrop {
  x: number
  y: number
  w: number
  h: number
}

export interface PhotoPresetEdit {
  crop?: PhotoPresetCrop | null
  rotate?: number
  flip_h?: boolean
  flip_v?: boolean
  brightness: number
  contrast: number
  saturation: number
  sharpness: number
}

export interface PhotoPresetTemplateParams {
  fit_mode?: string
  matte_color?: string
}

export interface PhotoPresetRecipe {
  orientation_deg: number
  template_params: PhotoPresetTemplateParams
  edit: PhotoPresetEdit
  dither: string
  strength: number
  palette_id: string
  auto_enhance: boolean
}

export interface PhotoPreset {
  asset_id: string
  version: number
  name: string
  note: string
  recipe: PhotoPresetRecipe
  updated_at: string | null
}

/** GET /api/v1/media/{asset_id}/photo-preset */
export interface PhotoPresetResponse {
  preset: PhotoPreset | null
  editable?: boolean
}

export interface Frame {
  id: string
  media_id: string | null
  template: string
  orientation_deg: number
  dither: string
  sha256: string
  byte_size: number
  width: number
  height: number
  format: string
  edit: Record<string, unknown>
  template_params: Record<string, unknown>
  is_dynamic: boolean
  created_at: string
  preview_url: string
  frame_url: string
}

export interface StudioRenderResult {
  frame_id: string | null
  asset_id: string | null
  template: string
  template_params: Record<string, unknown>
  dither: string
  strength: number
  palette_id?: string
  auto_enhance?: boolean
  orientation_deg: number
  edit: Record<string, unknown>
  width: number
  height: number
  preview_width?: number
  preview_height?: number
  bpp: number
  format: string
  byte_size: number
  sha256: string
  preview_data_url: string
  original_preview_data_url?: string | null
  color_histogram?: Record<string, number>
  resolved_texts?: Record<string, string>
  ctx_summary: Record<string, unknown>
  quota: QuotaState | null
  frame?: Frame
}

export interface WeatherInfo {
  city: string
  temperature_c: number
  apparent_c: number | null
  high: number | null
  low: number | null
  condition: string
  icon: string
  dress_advice?: string | null
  precipitation_probability: number | null
  source: string
  updated_at: string
}

export interface DeviceCurrentAsset {
  id: string
  title: string | null
  story_text: string | null
  media_type: string
  width: number | null
  height: number | null
  preview_url: string | null
}

export interface DeviceCurrentPlan {
  id: string
  status: string
  action: string
  reason: string
  source: string
  created_at: string
  delivered_at: string | null
  acked_at: string | null
  error_code: string | null
}

export interface DeviceCurrentFrame {
  id: string
  template?: string
  orientation_deg: number
  preview_url: string
}

export interface DeviceSummary {
  id: string
  name: string
  model: string
  hardware_id: string
  status: string
  role: DeviceRole
  group_id: string | null
  owner_user_id: string
  is_owner: boolean
  firmware_version: string | null
  hardware_revision: string | null
  claimed_at: string | null
  activated_at: string | null
  created_at: string
  last_seen_at: string | null
  online: boolean
  /** A sync was received within the recent window; this is NOT a live control channel. */
  recently_synced: boolean
  connection_state: string
  presence?: 'online' | 'sleeping' | 'offline'
  battery_percent: number | null
  charging: boolean | null
  power_source: string | null
  current_asset: DeviceCurrentAsset | null
  current_plan: DeviceCurrentPlan | null
  current_frame?: DeviceCurrentFrame | null
  last_refresh_at: string | null
  next_sync_at: string | null
  next_sync_reason: string | null
  config_version: number | null
  config_applied_version: number | null
  pending_config: boolean
  locked_asset: { id: string; title: string | null } | null
  ws_online: boolean
  audio_enabled?: boolean
  mic_enabled?: boolean
  volume?: number
  template?: string
  ai_enabled?: boolean
  refresh_summary?: {
    battery?: { mode?: string; interval_minutes?: number; daily_times?: string[] }
    usb?: { mode?: string; interval_minutes?: number; daily_times?: string[] }
  }
}

export interface DeviceState {
  connection_state: string
  presence?: 'online' | 'sleeping' | 'offline'
  online: boolean
  ws_online: boolean
  recently_synced: boolean
  online_window_seconds: number
  last_seen_at: string | null
  last_sync_at: string | null
  last_sync_ip: string | null
  next_sync_at: string | null
  next_sync_reason: string | null
  firmware_version: string | null
  running_partition: string | null
  ota_slot_bytes: number | null
  free_heap_bytes: number | null
  uptime_s: number | null
  config_version: number | null
  config_applied_version: number | null
  config_apply_error: string | null
  pending_config: boolean
  current_plan: DeviceCurrentPlan | null
  current_asset: DeviceCurrentAsset | null
  current_frame_id: string | null
  current_frame?: DeviceCurrentFrame | null
  current_source: string | null
  last_refresh_at: string | null
  last_refresh_ms: number | null
  locked_asset_id: string | null
  locked_asset: { id: string; title: string | null } | null
  lock_mode: string | null
  lock_expires_at: string | null
  battery_percent: number | null
  battery_mv: number | null
  charging: boolean | null
  power_source: string | null
  wifi_rssi: number | null
  temperature_c: number | null
  humidity_rh: number | null
  telemetry_recorded_at: string | null
  clock_estimated: boolean
  error_code: string | null
  checked_at: string
  /** Present on GET /devices/{id}/state: device readings first, networked fallback labelled. */
  environment?: EnvironmentSummary
}

export interface EnvironmentField {
  value: number
  unit: string
  source: 'device' | 'weather'
  source_label: string
  observed_at: string | null
}

export interface EnvironmentSummary {
  temperature_c: number | null
  humidity_rh: number | null
  source: 'device' | 'weather' | 'mixed' | 'unavailable'
  source_label: string
  is_fallback: boolean
  location: { name: string; latitude: number | null; longitude: number | null } | null
  observed_at: string | null
  fetched_at: string
  fields: {
    temperature_c?: EnvironmentField
    humidity_rh?: EnvironmentField
  }
  fallback_reason: string | null
}

export interface TelemetrySample {
  recorded_at?: string
  received_at?: string
  battery_percent: number | null
  battery_mv: number | null
  charging: boolean | null
  power_source: string | null
  temperature_c: number | null
  humidity_rh: number | null
  wifi_rssi: number | null
  uptime_s: number | null
  free_heap_bytes: number | null
  clock_estimated: boolean | null
  source?: string
}

export interface PlayHistoryItem {
  id: string
  asset_id: string | null
  frame_id: string | null
  plan_id: string | null
  title: string | null
  story: string | null
  source: string | null
  started_at: string
  ended_at: string | null
  redacted: boolean
}

export interface DeviceStateResponse extends DeviceState {
  device_id: string
  name: string
  role: DeviceRole
  model: string
  telemetry: TelemetrySample[]
  history: PlayHistoryItem[]
}

export interface DeviceDetail extends DeviceSummary {
  state: DeviceState
  albums: Array<{ id: string; name: string }>
  collaborator_count: number
  open_alerts: number
  next_sync_options: { sleep_poll_minutes: number[] }
}

export interface PlaybackScene {
  id?: string
  name: string
  enabled: boolean
  days: number[]
  start: string
  end: string
  template?: string | null
  album_id?: string | null
  palette_id?: string | null
}

export interface DeviceConfigOptions {
  templates: TemplateDef[]
  dithers: string[]
  palettes?: PaletteInfo[]
  orientations: Array<number | 'auto'>
  sleep_poll_options: number[]
  button_actions: string[]
  cache_max: number
  min_refresh_minutes: number
}

export interface DeviceConfigRefresh {
  queued: boolean
  reason: string
  plan_id?: string
  frame_id?: string
  asset_id?: string
  replaced_pending?: boolean
}

export interface DeviceConfigResponse {
  device_id: string
  version: number
  schema_version: number
  settings: DeviceSettings
  updated_at: string
  applied_version: number
  pending: boolean
  config_apply_error: string | null
  saved: boolean
  role?: DeviceRole
  refresh?: DeviceConfigRefresh | null
  options: DeviceConfigOptions
}

export interface DeviceSettings {
  schema_version?: number
  display: {
    template: string
    template_params: Record<string, unknown>
    orientation_deg: number | 'auto'
    mount_orientation: 'landscape' | 'portrait'
    mixed_orientation: 'filter' | 'crop'
    palette_id: string
    dither: string
    dither_params: { strength: number }
    auto_enhance?: boolean
    brightness: number
    contrast: number
    saturation: number
    sharpness: number
    widgets: Record<string, any>
  }
  refresh: {
    timezone: string
    battery: { mode: string; interval_minutes: number; daily_times: string[] }
    usb: { mode: string; interval_minutes: number; daily_times: string[] }
  }
  delivery: { sleep_poll_minutes: number; usb_realtime: boolean; airdrop_enabled: boolean; wake_for_reminders: boolean }
  dnd: { enabled: boolean; start: string; end: string; allow_critical: boolean }
  playback: { source?: 'photos' | 'storage_library'; order: string; sources: Array<{ album_id: string; weight?: number }>; asset_ids?: string[]; history_today_first: boolean; favorites_boost: number; no_repeat_last: number; scenes: PlaybackScene[] }
  content: { source_ids: string[] }
  buttons: Record<string, { short: string; double: string; long: string }>
  offline: { enabled: boolean; cache_count: number; fallback: string }
  audio: { speaker_enabled: boolean; mic_enabled: boolean; volume: number; prompt_tone: boolean; auto_play_photo_voice: boolean }
  ai: { enabled: boolean; wake_mode: string; xiaozhi_ws_url: string; agent_ref: string; voice: string; speech_rate: number; wake_word?: string; persona?: string }
  [key: string]: unknown
}

export interface ConfigRevision {
  id: string
  version: number
  settings: DeviceSettings
  created_at: string
  updated_by_user_id: string | null
}

export interface ConfigPreviewResult {
  preview_data_url: string
  original_preview_data_url?: string | null
  color_histogram?: Record<string, number> | null
  resolved_texts?: Record<string, string> | null
  asset_id: string | null
  template: string
  dither: string
  palette_id?: string
  orientation_deg: number
  preview_width?: number
  preview_height?: number
  byte_size: number
  sha256: string | null
  draft?: boolean
  settings_version_base: number | null
  ctx_summary: Record<string, unknown>
}

export interface DeviceQueueAsset {
  id: string
  title: string | null
  is_favorite: boolean
  captured_at: string | null
  created_at: string | null
  thumbnail_url: string | null
  preview_url: string | null
}

export interface DeviceQueueTakeover {
  id: string
  kind: string
  asset_id: string | null
  asset_title: string | null
  thumbnail_url: string | null
  message_text: string | null
  voice_clip_id: string | null
  priority: number
  status: string
  template: string | null
  created_at: string
}

export interface DeviceQueueResponse {
  current: DeviceQueueAsset | null
  current_source: string | null
  locked: { asset: DeviceQueueAsset | null; expires_at: string | null } | null
  pending_takeovers: DeviceQueueTakeover[]
  upcoming: DeviceQueueAsset[]
  total_eligible: number
  playback: {
    source?: 'photos' | 'storage_library'
    order: string
    favorites_boost: number
    no_repeat_last: number
    source_album_ids: string[]
    asset_ids?: string[]
  }
  schedule: {
    timezone: string
    battery: { mode?: string; interval_minutes?: number; daily_times?: string[] }
    usb: { mode?: string; interval_minutes?: number; daily_times?: string[] }
    next_sync_at: string | null
    next_sync_reason: string | null
  }
  checked_at: string
}

export interface PlaybackTemplateAlbum {
  id: string
  name: string
  is_system: boolean
  item_count: number
  cover_url: string | null
}

export interface PlaybackTemplateAsset {
  id: string
  media_type: string
  title: string | null
  is_favorite: boolean
  created_at: string | null
  captured_at: string | null
  thumbnail_url: string | null
  preview_url: string | null
}

/** A user-owned reusable selection of whole albums plus individually pinned photos. */
export interface PlaybackTemplate {
  id: string
  name: string
  version: number
  album_ids: string[]
  asset_ids: string[]
  albums: PlaybackTemplateAlbum[]
  assets: PlaybackTemplateAsset[]
  created_at: string
  updated_at: string
}

export interface PlaybackTemplateApplyResult {
  ok: boolean
  saved: boolean
  template_id: string
  template_name: string
  device_id: string
  device_name: string
  config_version: number
  applied_version: number
  pending: boolean
  playback: {
    order: string
    sources: Array<{ album_id: string; weight?: number }>
    asset_ids: string[]
  }
  eligible_count: number
  skipped_album_ids: string[]
  skipped_asset_ids: string[]
  updated_at: string
  message: string
}

export interface Collaborator {
  id: string
  user_id: string
  email: string | null
  display_name: string
  role: DeviceRole
  status: string
  created_at: string | null
}

export interface Invitation {
  id: string
  email: string
  role: DeviceRole
  expires_at: string
  accepted_at: string | null
  revoked_at: string | null
  created_at: string
  pending: boolean
}

export interface ShareLink {
  id: string
  mode: 'f' | 'd'
  label: string
  enabled: boolean
  expires_at: string | null
  max_uses: number | null
  use_count: number
  created_at: string
  last_used_at: string | null
  token?: string
  path?: string
  url?: string
  note?: string
}

export interface TakeoverEvent {
  id: string
  kind: string
  asset_id: string | null
  asset_title: string | null
  message_text: string | null
  voice_clip_id: string | null
  priority: number
  status: string
  plan_id: string | null
  template: string | null
  created_at: string
}

export interface Announcement {
  id: string
  kind: string
  title: string
  text: string
  voice_clip_id: string | null
  asset_id: string | null
  run_at: string
  enabled: boolean
  status: string
  sent_at: string | null
  audio_delivery_id: string | null
  created_at: string
}

export interface DeviceAlert {
  id: string
  kind: string
  severity: string
  title: string
  message: string
  status: string
  details: Record<string, unknown>
  created_at: string
  resolved_at: string | null
}

export interface SyncLogItem {
  id: string
  request_id: string | null
  occurred_at: string
  http_status: number | null
  latency_ms: number | null
  result: string | null
  plan_id: string | null
  action: string | null
  config_version: number | null
  next_sync_at: string | null
  error_code: string | null
}

export interface DeviceGroup {
  id: string
  name: string
  device_count: number
  created_at: string
}

export interface SpecialDate {
  id: string
  title: string
  date_type: string
  event_date: string | null
  lunar_month: number | null
  lunar_day: number | null
  recurring: boolean
  enabled: boolean
  notes: string
  device_id: string | null
  created_at: string
}

export interface ClaimResolveResult {
  enrollment_id: string
  state: string
  device_summary: {
    hardware_id: string
    model: string
    firmware_version: string | null
    hardware_rev: string | null
  }
  expires_at: string
  already_claimed: boolean
}

export interface ClaimAcceptResult {
  device_id: string
  status: string
  enrollment_id: string
  device_name: string
  message?: string
  already_claimed?: boolean
}

export interface ActionMessage {
  accepted?: boolean
  ok?: boolean
  message?: string
  delivered_hint?: boolean
  online?: boolean
  [key: string]: unknown
}

export interface InvitationAcceptResult {
  ok: boolean
  device_id: string
  device_name: string
  role: DeviceRole
}

/* ------------------------------------------------------------ device storage */

export type DeviceStorageState = 'unreported' | 'unmounted' | 'ready' | 'error'

export type DeviceStorageFileStatus =
  | 'queued'
  | 'uploading'
  | 'stored'
  | 'failed'
  | 'missing'
  | 'deleting'

export interface DeviceStorageInfo {
  supported: boolean
  mounted: boolean
  total_bytes: number | null
  free_bytes: number | null
  used_bytes: number | null
  /** Bytes actually occupied by files in the platform-managed directory. */
  managed_bytes: number
  /** Maximum number of files in the platform-managed directory. */
  library_limit: number
  card_name: string | null
  card_type: string | null
  error_code: string | null
  reported_at: string | null
  /** Distinct from the per-file status: a queue may be pending while the card is not mounted. */
  state: DeviceStorageState
  pending_uploads: number
  pending_deletions: number
}

export interface DeviceStorageFile {
  id: string
  frame_id: string
  /** Null when the backend cannot safely verify which library asset owns this on-card file. */
  asset_id: string | null
  title: string | null
  status: DeviceStorageFileStatus | string
  size_bytes: number | null
  sha256: string | null
  /** Six-colour finished-frame preview, not the original JPEG. */
  preview_url: string | null
  created_at: string
  stored_at: string | null
  error_code: string | null
}

export interface DeviceStorageCapabilities {
  manage: boolean
}

export interface DeviceStorageResponse {
  device_id: string
  storage: DeviceStorageInfo
  items: DeviceStorageFile[]
  capabilities: DeviceStorageCapabilities
}

/** 202-style acknowledgement returned by delete / clear-all. */
export interface StorageAcceptedResponse {
  accepted: boolean
  message?: string
  [key: string]: unknown
}
