# Fix Provider Metadata - Add Missing capabilities Field
# Phase N.0C Type Restoration Script

$ErrorActionPreference = "Stop"

Write-Host "🔧 Fixing Provider Metadata - Adding capabilities field..." -ForegroundColor Cyan

$files = @(
  "apps\backend\src\api\admin\__tests__\providers.admin.controller.test.ts"
)

$fixCount = 0

foreach ($file in $files) {
  $fullPath = Join-Path $PSScriptRoot "..\$file"
  
  if (Test-Path $fullPath) {
    Write-Host "Processing: $file" -ForegroundColor Yellow
    
    $content = Get-Content $fullPath -Raw
    $originalContent = $content
    
    # Pattern 1: Add capabilities after version in 3-field metadata
    $pattern1 = '(name: "[^"]+",\s*type: ProviderType\.\w+,\s*version: "[^"]+",)\s*(\n\s*})'
    $replacement1 = '$1`n          capabilities: {},$2'
    $content = $content -replace $pattern1, $replacement1
    
    # Pattern 2: Add capabilities after version when description is missing
    $pattern2 = '(version: "[\d\.]+",)(\s*\n\s*},)'
    if ($content -notmatch 'capabilities:') {
      $content = $content -replace $pattern2, '$1`n          capabilities: {},$2'
    }
    
    if ($content -ne $originalContent) {
      Set-Content -Path $fullPath -Value $content -NoNewline
      $fixCount++
      Write-Host "  ✓ Fixed metadata objects in $file" -ForegroundColor Green
    } else {
      Write-Host "  - No changes needed in $file" -ForegroundColor Gray
    }
  } else {
    Write-Host "  ⚠ File not found: $file" -ForegroundColor Red
  }
}

Write-Host "`n✅ Fixed $fixCount file(s)" -ForegroundColor Green
Write-Host "Run 'npm run build' to verify fixes" -ForegroundColor Cyan
