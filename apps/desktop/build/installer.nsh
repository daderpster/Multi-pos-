; Asks once what kind of business this PC is for. The app reads the answer on its first start; a store that already exists always wins over it.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1" ; always for this Windows user, so no administrator is needed
!macroend

!macro customPageAfterChangeDir
  Var EditionRetail
  Var EditionFood
  Var EditionChoice

  Page custom EditionPage EditionLeave

  Function EditionPage
    ${if} ${isUpdated}
      Abort
    ${endIf}
    ${if} ${FileExists} "$APPDATA\${PRODUCT_NAME}\edition.txt"
      Abort
    ${endIf}
    !insertmacro MUI_HEADER_TEXT "What is this PC for?" "You get the version made for that kind of business."
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateRadioButton} 10u 6u 280u 12u "Retail store"
    Pop $EditionRetail
    ${NSD_CreateLabel} 22u 19u 270u 20u "Shops, supermarkets, boutiques: barcodes, stock, returns and layaways."
    Pop $0
    ${NSD_CreateRadioButton} 10u 46u 280u 12u "Restaurant or bar"
    Pop $EditionFood
    ${NSD_CreateLabel} 22u 59u 270u 20u "Restaurants, bars, cafes: tables, kitchen screen, split bills and order numbers."
    Pop $0
    ${NSD_CreateLabel} 10u 92u 282u 30u "Do you have both? Install the right version on the PC of each business, then link them to see all reports in one place."
    Pop $0
    ${if} $EditionChoice == "restaurant"
      ${NSD_Check} $EditionFood
    ${else}
      ${NSD_Check} $EditionRetail
    ${endIf}
    nsDialogs::Show
  FunctionEnd

  Function EditionLeave
    ${NSD_GetState} $EditionFood $0
    ${if} $0 == ${BST_CHECKED}
      StrCpy $EditionChoice "restaurant"
    ${else}
      StrCpy $EditionChoice "retail"
    ${endIf}
  FunctionEnd
!macroend

; Also remembers the folder the installer was started from, so new versions placed there are found. An update runs from a cache folder and must not change it.
!macro customInstall
  ${ifNot} ${isUpdated}
    CreateDirectory "$APPDATA\${PRODUCT_NAME}"
    FileOpen $0 "$APPDATA\${PRODUCT_NAME}\update-source.txt" w
    FileWriteUTF16LE $0 "$EXEDIR"
    FileClose $0
    ${GetParameters} $R0
    ${GetOptions} $R0 "/EDITION=" $R1
    ${ifNot} ${Errors}
      StrCpy $EditionChoice $R1
    ${endIf}
    ${if} $EditionChoice != ""
      FileOpen $0 "$APPDATA\${PRODUCT_NAME}\edition.txt" w
      FileWrite $0 $EditionChoice
      FileClose $0
    ${endIf}
  ${endIf}
!macroend
