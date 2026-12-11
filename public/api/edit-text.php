<?php
declare(strict_types=1);

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CODE_SUBMISSIONS = 2;

if (function_exists('set_time_limit')) {
    @set_time_limit(120);
}

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

$privateConfig = [];
$documentRoot = realpath((string) ($_SERVER['DOCUMENT_ROOT'] ?? ''));
if ($documentRoot !== false) {
    $privateConfigPath = dirname($documentRoot) . '/paperwork-config.php';
    if (is_file($privateConfigPath)) {
        $loadedConfig = require $privateConfigPath;
        if (is_array($loadedConfig)) {
            $privateConfig = $loadedConfig;
        }
    }
}

function respond(int $status, array $payload): never
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_SLASHES);
    exit;
}

function required_env(string $name): string
{
    global $privateConfig;

    $value = getenv($name);
    if (($value === false || trim($value) === '') && isset($privateConfig[$name])) {
        $value = $privateConfig[$name];
    }
    if ($value === false || trim($value) === '') {
        respond(503, ['error' => 'The editing service is not configured.']);
    }

    return (string) $value;
}

function release_document_lock(PDO $database, int $inviteId, ?string $documentHash = null, bool $expireAfterUse = false): void
{
    if ($documentHash === null) {
        $statement = $database->prepare(
            'UPDATE paperwork_invites SET processing_started_at = NULL WHERE id = :id'
        );
        $statement->execute(['id' => $inviteId]);
        return;
    }

    $statement = $database->prepare(
        'UPDATE paperwork_invites
         SET document_hash = :document_hash,
             processing_started_at = NULL,
             active = CASE WHEN :expire_flag = 1 THEN 0 ELSE active END
         WHERE id = :id'
    );
    $statement->execute([
        'document_hash' => $documentHash,
        'expire_flag' => $expireAfterUse ? 1 : 0,
        'id' => $inviteId,
    ]);
}

function find_system_font(bool $bold = false): ?string
{
    $candidates = $bold
        ? [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
            '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
            '/usr/share/fonts/liberation/LiberationSans-Bold.ttf',
            '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
            '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
        ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
            '/usr/share/fonts/liberation/LiberationSans-Regular.ttf',
            '/usr/share/fonts/truetype/freefont/FreeSans.ttf',
            '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
        ];
    foreach ($candidates as $path) {
        if (is_file($path) && is_readable($path)) {
            return $path;
        }
    }
    return null;
}

function sample_box_colors($img, int $x, int $y, int $w, int $h, int $imgW, int $imgH): array
{
    $bgSamples = [];
    $pad = 3;
    $x0 = max(0, $x - $pad);
    $y0 = max(0, $y - $pad);
    $x1 = min($imgW - 1, $x + $w + $pad);
    $y1 = min($imgH - 1, $y + $h + $pad);

    for ($px = $x0; $px <= $x1; $px += max(1, (int) (($x1 - $x0) / 20))) {
        foreach ([$y0, $y1] as $py) {
            $rgb = imagecolorat($img, $px, $py);
            $bgSamples[] = [($rgb >> 16) & 0xFF, ($rgb >> 8) & 0xFF, $rgb & 0xFF];
        }
    }
    for ($py = $y0; $py <= $y1; $py += max(1, (int) (($y1 - $y0) / 10))) {
        foreach ([$x0, $x1] as $px) {
            $rgb = imagecolorat($img, $px, $py);
            $bgSamples[] = [($rgb >> 16) & 0xFF, ($rgb >> 8) & 0xFF, $rgb & 0xFF];
        }
    }

    $bgR = 255; $bgG = 255; $bgB = 255;
    if (count($bgSamples) > 0) {
        usort($bgSamples, fn($a, $b) => ($a[0] + $a[1] + $a[2]) <=> ($b[0] + $b[1] + $b[2]));
        $mid = $bgSamples[(int) (count($bgSamples) / 2)];
        [$bgR, $bgG, $bgB] = $mid;
    }

    $bestDist = -1;
    $fgR = 24; $fgG = 24; $fgB = 24;
    $inkPixels = 0;
    $totalPixels = 0;

    $ix0 = max(0, $x);
    $iy0 = max(0, $y);
    $ix1 = min($imgW - 1, $x + $w);
    $iy1 = min($imgH - 1, $y + $h);

    for ($py = $iy0; $py <= $iy1; $py++) {
        for ($px = $ix0; $px <= $ix1; $px++) {
            $totalPixels++;
            $rgb = imagecolorat($img, $px, $py);
            $r = ($rgb >> 16) & 0xFF;
            $g = ($rgb >> 8) & 0xFF;
            $b = $rgb & 0xFF;
            $dist = abs($r - $bgR) + abs($g - $bgG) + abs($b - $bgB);
            if ($dist > 65) {
                $inkPixels++;
                if ($dist > $bestDist) {
                    $bestDist = $dist;
                    $fgR = $r;
                    $fgG = $g;
                    $fgB = $b;
                }
            }
        }
    }

    $isBold = $totalPixels > 0 && ($inkPixels / $totalPixels) > 0.24;
    return [
        'bg' => [$bgR, $bgG, $bgB],
        'fg' => [$fgR, $fgG, $fgB],
        'bold' => $isBold,
    ];
}

function render_self_hosted_edits(string $tmpPath, string $mimeType, array $changes): array
{
    if (!extension_loaded('gd')) {
        respond(503, ['error' => 'Image processing (PHP GD) is not enabled on this server.']);
    }

    $rawBytes = file_get_contents($tmpPath);
    if (!is_string($rawBytes) || $rawBytes === '') {
        respond(400, ['error' => 'Unable to read uploaded image.']);
    }

    $img = @imagecreatefromstring($rawBytes);
    if ($img === false) {
        respond(415, ['error' => 'Unable to decode uploaded image.']);
    }

    imagealphablending($img, true);
    imagesavealpha($img, true);
    $imgW = imagesx($img);
    $imgH = imagesy($img);

    $regularFont = find_system_font(false);
    $boldFont = find_system_font(true) ?? $regularFont;

    foreach ($changes as $change) {
        $bbox = $change['bbox'] ?? null;
        if (!is_array($bbox) || !isset($bbox['x'], $bbox['y'], $bbox['width'], $bbox['height'])) {
            continue;
        }

        $x = max(0, (int) $bbox['x']);
        $y = max(0, (int) $bbox['y']);
        $w = max(4, min($imgW - $x, (int) $bbox['width']));
        $h = max(4, min($imgH - $y, (int) $bbox['height']));

        $colors = sample_box_colors($img, $x, $y, $w, $h, $imgW, $imgH);
        [$bgR, $bgG, $bgB] = $colors['bg'];
        [$fgR, $fgG, $fgB] = $colors['fg'];
        $fontFile = $colors['bold'] ? $boldFont : $regularFont;

        $bgColor = imagecolorallocate($img, $bgR, $bgG, $bgB);
        imagefilledrectangle(
            $img,
            max(0, $x - 2),
            max(0, $y - 2),
            min($imgW - 1, $x + $w + 2),
            min($imgH - 1, $y + $h + 2),
            $bgColor
        );

        $fgColor = imagecolorallocate($img, $fgR, $fgG, $fgB);
        $text = (string) $change['to'];

        $boxCenter = $x + ($w / 2);
        $isCentered = abs($boxCenter - ($imgW / 2)) < ($imgW * 0.08);
        $isRightAligned = !$isCentered && ($x > $imgW * 0.52);

        if ($fontFile !== null && function_exists('imagettftext')) {
            $fontSize = max(8.0, $h * 0.74);
            $tb = imagettfbbox($fontSize, 0, $fontFile, $text);
            $textW = abs($tb[2] - $tb[0]);
            $textH = abs($tb[7] - $tb[1]);

            $maxAllowedW = $isCentered ? ($imgW * 0.88) : max($w * 1.35, $imgW - $x - 16);
            if ($textW > $maxAllowedW && $textW > 0) {
                $fontSize = max(7.0, $fontSize * ($maxAllowedW / $textW));
                $tb = imagettfbbox($fontSize, 0, $fontFile, $text);
                $textW = abs($tb[2] - $tb[0]);
                $textH = abs($tb[7] - $tb[1]);
            }

            if ($isCentered) {
                $drawX = (int) round(($imgW - $textW) / 2);
            } elseif ($isRightAligned) {
                $drawX = (int) round(($x + $w) - $textW);
            } else {
                $drawX = $x;
            }
            $drawX = max(4, min($imgW - $textW - 4, $drawX));
            $drawY = (int) round($y + (($h + $textH) / 2) - 1);

            imagettftext($img, $fontSize, 0, $drawX, $drawY, $fgColor, $fontFile, $text);
        } else {
            $gdFont = $h >= 24 ? 5 : ($h >= 16 ? 4 : 3);
            $charW = imagefontwidth($gdFont);
            $charH = imagefontheight($gdFont);
            $textW = strlen($text) * $charW;
            $drawX = $isCentered
                ? (int) round(($imgW - $textW) / 2)
                : ($isRightAligned ? (int) round(($x + $w) - $textW) : $x);
            $drawY = (int) round($y + (($h - $charH) / 2));
            imagestring($img, $gdFont, max(2, $drawX), max(2, $drawY), $text, $fgColor);
        }
    }

    ob_start();
    if ($mimeType === 'image/png') {
        imagepng($img, null, 6);
        $outMime = 'image/png';
    } elseif ($mimeType === 'image/webp' && function_exists('imagewebp')) {
        imagewebp($img, null, 92);
        $outMime = 'image/webp';
    } else {
        imagejpeg($img, null, 94);
        $outMime = 'image/jpeg';
    }
    $outBytes = (string) ob_get_clean();
    imagedestroy($img);

    if ($outBytes === '') {
        respond(500, ['error' => 'Failed to encode edited image.']);
    }

    return [
        'bytes' => $outBytes,
        'data_url' => 'data:' . $outMime . ';base64,' . base64_encode($outBytes),
    ];
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST');
    respond(405, ['error' => 'Method not allowed.']);
}

$allowedOrigin = required_env('PAPERWORK_ALLOWED_ORIGIN');
$requestOrigin = $_SERVER['HTTP_ORIGIN'] ?? '';
if ($requestOrigin === '' || !hash_equals(rtrim($allowedOrigin, '/'), rtrim($requestOrigin, '/'))) {
    respond(403, ['error' => 'Request origin is not allowed.']);
}

$inviteCode = trim((string) ($_POST['inviteCode'] ?? ''));
$changesJson = (string) ($_POST['changes'] ?? '');
$upload = $_FILES['image'] ?? null;

if ($inviteCode === '' || strlen($inviteCode) > 128) {
    respond(400, ['error' => 'Enter a valid invite code.']);
}

$changes = json_decode($changesJson, true);
if (!is_array($changes) || count($changes) < 1 || count($changes) > 50) {
    respond(400, ['error' => 'Provide valid original and replacement text.']);
}

$validatedChanges = [];
$seenOriginals = [];
foreach ($changes as $change) {
    if (
        !is_array($change)
        || !isset($change['from'], $change['to'])
        || !is_string($change['from'])
        || !is_string($change['to'])
    ) {
        respond(400, ['error' => 'Provide valid original and replacement text.']);
    }

    $original = trim($change['from']);
    $replacement = trim($change['to']);
    $originalKey = mb_strtolower($original);
    if (
        $original === ''
        || $replacement === ''
        || mb_strlen($original) > 500
        || mb_strlen($replacement) > 500
        || isset($seenOriginals[$originalKey])
    ) {
        respond(400, ['error' => 'Each text change must be complete and use a unique original.']);
    }

    $bbox = null;
    if (isset($change['bbox']) && is_array($change['bbox'])) {
        $bbox = [
            'x' => (int) ($change['bbox']['x'] ?? 0),
            'y' => (int) ($change['bbox']['y'] ?? 0),
            'width' => (int) ($change['bbox']['width'] ?? 0),
            'height' => (int) ($change['bbox']['height'] ?? 0),
        ];
    }

    $seenOriginals[$originalKey] = true;
    $validatedChanges[] = ['from' => $original, 'to' => $replacement, 'bbox' => $bbox];
}
$changes = $validatedChanges;

if (!is_array($upload) || ($upload['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK) {
    respond(400, ['error' => 'Upload a JPG, PNG, or WebP image.']);
}
if (($upload['size'] ?? 0) < 1 || $upload['size'] > MAX_IMAGE_BYTES) {
    respond(413, ['error' => 'The image must be 8 MiB or smaller.']);
}

$temporaryPath = (string) ($upload['tmp_name'] ?? '');
if (!is_uploaded_file($temporaryPath)) {
    respond(400, ['error' => 'The uploaded image is invalid.']);
}

$mimeType = (new finfo(FILEINFO_MIME_TYPE))->file($temporaryPath);
$allowedTypes = [
    'image/jpeg' => 'jpg',
    'image/png' => 'png',
    'image/webp' => 'webp',
];
if (!is_string($mimeType) || !isset($allowedTypes[$mimeType])) {
    respond(415, ['error' => 'Imaginary Ai accepts JPG, PNG, or WebP images. PDF is not supported.']);
}
if (@getimagesize($temporaryPath) === false) {
    respond(415, ['error' => 'The uploaded file is not a valid image.']);
}
$inputDocumentHash = hash_file('sha256', $temporaryPath);
if (!is_string($inputDocumentHash)) {
    respond(400, ['error' => 'The uploaded image could not be verified.']);
}

$databaseDsn = required_env('PAPERWORK_DB_DSN');
$databaseUser = required_env('PAPERWORK_DB_USER');
$databasePassword = required_env('PAPERWORK_DB_PASSWORD');
$invitePepper = required_env('PAPERWORK_INVITE_PEPPER');

$expireAfterThisSubmit = false;

try {
    $database = new PDO(
        $databaseDsn,
        $databaseUser,
        $databasePassword,
        [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ],
    );

    $codeHash = hash_hmac('sha256', $inviteCode, $invitePepper);
    $database->beginTransaction();
    $statement = $database->prepare(
        'SELECT id, document_hash, active, usage_count, usage_limit, processing_started_at
         FROM paperwork_invites
         WHERE code_hash = :code_hash
         FOR UPDATE'
    );
    $statement->execute(['code_hash' => $codeHash]);
    $invite = $statement->fetch();

    if (!$invite) {
        $database->rollBack();
        respond(403, ['error' => 'This invite code is not valid.']);
    }

    $currentUses = (int) ($invite['usage_count'] ?? 0);
    $maxAllowedUses = min(MAX_CODE_SUBMISSIONS, max(1, (int) ($invite['usage_limit'] ?? MAX_CODE_SUBMISSIONS)));

    if ((int) $invite['active'] !== 1 || $currentUses >= MAX_CODE_SUBMISSIONS || $currentUses >= $maxAllowedUses) {
        $database->rollBack();
        respond(403, ['error' => 'This invite code has expired (maximum 2 submissions reached).']);
    }
    if (
        is_string($invite['document_hash'])
        && $invite['document_hash'] !== ''
        && !hash_equals($invite['document_hash'], $inputDocumentHash)
    ) {
        $database->rollBack();
        respond(403, ['error' => 'This invite code is linked to a different document.']);
    }

    $processingStartedAt = is_string($invite['processing_started_at'])
        ? strtotime($invite['processing_started_at'])
        : false;
    if ($processingStartedAt !== false && $processingStartedAt > time() - 300) {
        $database->rollBack();
        respond(409, ['error' => 'An edit is already processing for this document.']);
    }

    $newUsageCount = $currentUses + 1;
    $expireAfterThisSubmit = ($newUsageCount >= MAX_CODE_SUBMISSIONS);

    $update = $database->prepare(
        'UPDATE paperwork_invites
         SET document_hash = COALESCE(document_hash, :document_hash),
             usage_count = :new_usage_count,
             usage_limit = :usage_limit,
             edit_count = edit_count + 1,
             last_used_at = CURRENT_TIMESTAMP,
             processing_started_at = CURRENT_TIMESTAMP
         WHERE id = :id'
    );
    $update->execute([
        'document_hash' => $inputDocumentHash,
        'new_usage_count' => $newUsageCount,
        'usage_limit' => MAX_CODE_SUBMISSIONS,
        'id' => $invite['id'],
    ]);
    $inviteId = (int) $invite['id'];
    $database->commit();
} catch (Throwable $error) {
    if (isset($database) && $database->inTransaction()) {
        $database->rollBack();
    }
    respond(503, ['error' => 'Invite validation is temporarily unavailable.']);
}

$editedImage = render_self_hosted_edits($temporaryPath, $mimeType, $changes);

release_document_lock($database, $inviteId, hash('sha256', $editedImage['bytes']), $expireAfterThisSubmit);
respond(200, ['image' => $editedImage['data_url']]);
