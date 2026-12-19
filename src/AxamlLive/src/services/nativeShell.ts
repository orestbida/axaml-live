import { formFactorLabel, formFactors } from "../xaml/formFactors";

/** Codicons (the panel's toolbar icons) as path data. */
const icons = {
    zoomOut:
        "M12.027 6.149a5.52 5.52 0 0 1-1.27 3.908l4.26 4.26-.7.71-4.26-4.27a5.52 5.52 0 1 1 1.97-4.608zm-5.45 4.888a4.51 4.51 0 0 0 3.18-1.32l-.04.02a4.51 4.51 0 0 0 1.36-3.2 4.5 4.5 0 1 0-4.5 4.5zm-2.54-4.98h5v1h-5v-1z",
    zoomIn: "M12.027 6.149a5.52 5.52 0 0 1-1.27 3.908l4.26 4.26-.7.71-4.26-4.27a5.52 5.52 0 1 1 1.97-4.608zm-5.45 4.888a4.51 4.51 0 0 0 3.18-1.32l-.04.02a4.51 4.51 0 0 0 1.36-3.2 4.5 4.5 0 1 0-4.5 4.5zm2.44-4v-1h-2v-2h-1v2h-2v1h2v2h1v-2h2z",
    input: "M14 3H3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V4a1 1 0 0 0-1-1zm0 8H3V4h11v7zm-3-6h-1v1h1V5zm-1 2H9v1h1V7zm2-2h1v1h-1V5zm1 4h-1v1h1V9zM6 9h5v1H6V9zm7-2h-2v1h2V7zM8 5h1v1H8V5zm0 2H7v1h1V7zM4 9h1v1H4V9zm0-4h1v1H4V5zm3 0H6v1h1V5zM4 7h2v1H4V7z",
    native: "M14.5 2h-13l-.5.5v11l.5.5h13l.5-.5v-11l-.5-.5zM14 13H2V6h12v7zm0-8H2V3h12v2z",
    restart:
        "M12.75 8a4.5 4.5 0 0 1-8.61 1.834l-1.391.565A6.001 6.001 0 0 0 14.25 8 6 6 0 0 0 3.5 4.334V2.5H2v4l.75.75h3.5v-1.5H4.352A4.5 4.5 0 0 1 12.75 8z",
    build: "M14.773 3.485l-.78-.184-2.108 2.096-1.194-1.216 2.056-2.157-.18-.792a4.42 4.42 0 0 0-1.347-.228 3.64 3.64 0 0 0-1.457.28 3.824 3.824 0 0 0-1.186.84 3.736 3.736 0 0 0-.875 1.265 3.938 3.938 0 0 0 0 2.966 335.341 335.341 0 0 0-6.173 6.234c-.21.275-.31.618-.284.963a1.403 1.403 0 0 0 .464.967c.124.135.272.247.437.328.17.075.353.118.538.127.316-.006.619-.126.854-.337 1.548-1.457 4.514-4.45 6.199-6.204.457.194.948.294 1.444.293a3.736 3.736 0 0 0 2.677-1.133 3.885 3.885 0 0 0 1.111-2.73 4.211 4.211 0 0 0-.196-1.378zM2.933 13.928a.31.31 0 0 1-.135.07.437.437 0 0 1-.149 0 .346.346 0 0 1-.144-.057.336.336 0 0 1-.114-.11c-.14-.143-.271-.415-.14-.568 1.37-1.457 4.191-4.305 5.955-6.046.1.132.21.258.328.376.118.123.245.237.38.341-1.706 1.75-4.488 4.564-5.98 5.994zm11.118-9.065c.002.765-.296 1.5-.832 2.048a2.861 2.861 0 0 1-4.007 0 2.992 2.992 0 0 1-.635-3.137A2.748 2.748 0 0 1 10.14 2.18a2.76 2.76 0 0 1 1.072-.214h.254L9.649 3.839v.696l1.895 1.886h.66l1.847-1.816v.258zM3.24 6.688h1.531l.705.717.678-.674-.665-.678V6.01l.057-1.649-.22-.437-2.86-1.882-.591.066-.831.849-.066.599 1.838 2.918.424.215zm-.945-3.632L4.609 4.58 4.57 5.703H3.494L2.002 3.341l.293-.285zm7.105 6.96l.674-.673 3.106 3.185a1.479 1.479 0 0 1 0 2.039 1.404 1.404 0 0 1-1.549.315 1.31 1.31 0 0 1-.437-.315l-3.142-3.203.679-.678 3.132 3.194a.402.402 0 0 0 .153.105.477.477 0 0 0 .359 0 .403.403 0 0 0 .153-.105.436.436 0 0 0 .1-.153.525.525 0 0 0 .036-.184.547.547 0 0 0-.035-.184.436.436 0 0 0-.1-.153L9.4 10.016z",
    rulers: "M4 1L3 2v12l1 1h8l1-1V2l-1-1H4zm0 2V2h8v12H4v-1h2v-1H4v-2h4V9H4V7h2V6H4V4h4V3H4z",
    select: "M1 3l1-1h12l1 1v6h-1V3H2v8h5v1H2l-1-1V3zm14.707 9.707L9 6v9.414l2.707-2.707h4zM10 13V8.414l3.293 3.293h-2L10 13z",
    log: "M19.5 0v1.5L21 3v19.5L19.5 24h-15L3 22.5V3l1.5-1.5V0H6v1.5h3V0h1.5v1.5h3V0H15v1.5h3V0h1.5zm-15 22.5h15V3h-15v19.5zM7.5 6h9v1.5h-9V6zm9 6h-9v1.5h9V12zm-9 6h9v1.5h-9V18z",
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The native window's shell: the preview toolbar of VS Code (same controls, same settings: the host sends changes back
 * as the panel's messages) above the view. Named Axl* for the host (src/NativeHost/Toolbar.cs). It is loaded with the
 * app's own Avalonia and theme, so only basic controls.
 */
export function nativeShellXaml(): string {
    const icon = (data: string) => `<PathIcon Width="14" Height="14" Data="${data}"/>`;
    const button = (name: string, tip: string, data: string, toggle = false) =>
        `<${toggle ? "ToggleButton" : "Button"} x:Name="${name}" ToolTip.Tip="${esc(tip)}">${icon(data)}</${toggle ? "ToggleButton" : "Button"}>`;
    const item = (tag: string, label: string) => `<ComboBoxItem Tag="${esc(tag)}" Content="${esc(label)}"/>`;
    const zooms = [["fit", "Fit"], ...[25, 50, 75, 100, 125, 150, 200, 300, 400].map((z) => [String(z / 100), `${z}%`])];
    return `<UserControl xmlns="https://github.com/avaloniaui" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
  <DockPanel>
    <ThemeVariantScope x:Name="AxlChrome" DockPanel.Dock="Top" RequestedThemeVariant="Dark">
      <Border Background="{DynamicResource SystemControlBackgroundChromeMediumLowBrush}" BorderThickness="0,0,0,1"
              BorderBrush="{DynamicResource SystemControlForegroundBaseLowBrush}" Padding="6,3">
        <Border.Styles>
          <Style Selector="Button, ToggleButton">
            <Setter Property="Padding" Value="5"/>
            <Setter Property="MinHeight" Value="0"/>
            <Setter Property="MinWidth" Value="0"/>
            <Setter Property="Background" Value="Transparent"/>
            <Setter Property="BorderThickness" Value="0"/>
            <Setter Property="VerticalAlignment" Value="Center"/>
          </Style>
          <Style Selector="ComboBox, TextBox">
            <Setter Property="MinHeight" Value="24"/>
            <Setter Property="Padding" Value="6,2"/>
            <Setter Property="FontSize" Value="12"/>
            <Setter Property="VerticalAlignment" Value="Center"/>
          </Style>
          <Style Selector="TextBlock">
            <Setter Property="FontSize" Value="12"/>
            <Setter Property="VerticalAlignment" Value="Center"/>
          </Style>
        </Border.Styles>
        <StackPanel Orientation="Horizontal" Spacing="4">
          ${button("AxlZoomOut", "Zoom out", icons.zoomOut)}
          <ComboBox x:Name="AxlZoom" ToolTip.Tip="Zoom">${zooms.map(([t, l]) => item(t, l)).join("")}</ComboBox>
          ${button("AxlZoomIn", "Zoom in", icons.zoomIn)}
          <ComboBox x:Name="AxlTheme" ToolTip.Tip="Theme variant">${item("Default", "App theme")}${item("Light", "Light")}${item("Dark", "Dark")}</ComboBox>
          <ComboBox x:Name="AxlSize" ToolTip.Tip="Size: the view's design size, a device, or a custom size">${formFactors
              .map((f) => item(f.id, formFactorLabel(f)))
              .join("")}</ComboBox>
          <StackPanel x:Name="AxlCustom" Orientation="Horizontal" Spacing="4" IsVisible="False">
            <TextBox x:Name="AxlWidth" Width="64" ToolTip.Tip="Width (logical pixels)"/>
            <TextBlock Text="×"/>
            <TextBox x:Name="AxlHeight" Width="64" ToolTip.Tip="Height (logical pixels)"/>
          </StackPanel>
          ${button("AxlInput", "Mouse and keyboard input to the view", icons.input, true)}
          ${button("AxlRulers", "Rulers", icons.rulers, true)}
          ${button("AxlSelect", "Select an element: click it to go to its XAML (Esc to stop)", icons.select, true)}
          ${button("AxlNative", "Back to the preview in VS Code (closes this window)", icons.native, true)}
          ${button("AxlRestart", "Restart the previewer", icons.restart)}
          ${button("AxlBuild", "Build the project and reload the preview", icons.build)}
          ${button("AxlLog", "Show the Avalonia output log", icons.log)}
        </StackPanel>
      </Border>
    </ThemeVariantScope>
    <Grid RowDefinitions="Auto,*" ColumnDefinitions="Auto,*">
      <Border x:Name="AxlRulerCorner" Width="18" Height="18" IsVisible="False"/>
      <Canvas x:Name="AxlRulerTop" Grid.Column="1" Height="18" ClipToBounds="True" IsVisible="False"/>
      <Canvas x:Name="AxlRulerLeft" Grid.Row="1" Width="18" ClipToBounds="True" IsVisible="False"/>
    <Panel Grid.Row="1" Grid.Column="1">
      <Border x:Name="AxlCanvasDark" Background="#333337" IsVisible="True">
        <Border>
          <Border.Background>
            <VisualBrush TileMode="Tile" SourceRect="0,0,15,15" DestinationRect="0,0,15,15">
              <VisualBrush.Visual>
                <Canvas Width="15" Height="15"><Rectangle Width="15" Height="1" Fill="#3C3C41"/><Rectangle Width="1" Height="15" Fill="#3C3C41"/></Canvas>
              </VisualBrush.Visual>
            </VisualBrush>
          </Border.Background>
        </Border>
      </Border>
      <Border x:Name="AxlCanvasLight" Background="#E4E4E6" IsVisible="False">
        <Border>
          <Border.Background>
            <VisualBrush TileMode="Tile" SourceRect="0,0,15,15" DestinationRect="0,0,15,15">
              <VisualBrush.Visual>
                <Canvas Width="15" Height="15"><Rectangle Width="15" Height="1" Fill="#D8D8DB"/><Rectangle Width="1" Height="15" Fill="#D8D8DB"/></Canvas>
              </VisualBrush.Visual>
            </VisualBrush>
          </Border.Background>
        </Border>
      </Border>
      <ScrollViewer x:Name="AxlScroller" HorizontalScrollBarVisibility="Auto" VerticalScrollBarVisibility="Auto">
        <LayoutTransformControl x:Name="AxlZoomHost" HorizontalAlignment="Center" VerticalAlignment="Center" Margin="24,24,16,16">
          <Grid ColumnDefinitions="Auto,8" RowDefinitions="Auto,8">
            <Border x:Name="AxlFrame" BoxShadow="0 2 14 0 #60000000">
              <!-- the view on its window's background (Fluent, else Simple), in the theme variant chosen in the toolbar -->
              <ThemeVariantScope x:Name="AxlViewTheme">
                <Border Background="{DynamicResource ThemeBackgroundBrush}">
                  <Border Background="{DynamicResource SystemControlBackgroundAltHighBrush}">
                    <Border x:Name="AxlViewBack" ClipToBounds="True">
                      <ContentControl x:Name="AxlView" HorizontalContentAlignment="Stretch" VerticalContentAlignment="Stretch"/>
                    </Border>
                  </Border>
                </Border>
              </ThemeVariantScope>
            </Border>
            <!-- a hairline around the view, so it stands apart from the canvas in any theme -->
            <Border x:Name="AxlFrameLine" Margin="-1" BorderThickness="1" BorderBrush="#73FFFFFF" IsHitTestVisible="False"/>
            <Canvas x:Name="AxlOverlay" IsHitTestVisible="False">
              <Panel x:Name="AxlCursor" IsVisible="False">
                <Rectangle x:Name="AxlCursorRect" Stroke="#3794FF" StrokeThickness="1" StrokeDashArray="4,3"/>
              </Panel>
              <Border x:Name="AxlCursorLabel" IsVisible="False" Background="#3794FF" Padding="4,1" CornerRadius="2">
                <TextBlock x:Name="AxlCursorText" Foreground="White" FontSize="11"/>
              </Border>
              <Panel x:Name="AxlHover" IsVisible="False">
                <Rectangle x:Name="AxlHoverRect" Stroke="#3794FF" StrokeThickness="1" Fill="#1F3794FF"/>
              </Panel>
              <Border x:Name="AxlHoverLabel" IsVisible="False" Background="#3794FF" Padding="4,1" CornerRadius="2">
                <TextBlock x:Name="AxlHoverText" Foreground="White" FontSize="11"/>
              </Border>
            </Canvas>
            <Border x:Name="AxlHandleE" Grid.Column="1" Cursor="SizeWestEast" Background="Transparent" ToolTip.Tip="Drag to change the width">
              <Border Width="3" Height="28" CornerRadius="1.5" Background="#808A8A8A" VerticalAlignment="Center"/>
            </Border>
            <Border x:Name="AxlHandleS" Grid.Row="1" Cursor="SizeNorthSouth" Background="Transparent" ToolTip.Tip="Drag to change the height">
              <Border Height="3" Width="28" CornerRadius="1.5" Background="#808A8A8A" HorizontalAlignment="Center"/>
            </Border>
            <Border x:Name="AxlHandleSE" Grid.Row="1" Grid.Column="1" Cursor="BottomRightCorner" Background="Transparent" ToolTip.Tip="Drag to change the size">
              <Border Width="6" Height="6" CornerRadius="1" Background="#808A8A8A"/>
            </Border>
          </Grid>
        </LayoutTransformControl>
      </ScrollViewer>
      <Border x:Name="AxlSizeLabel" IsVisible="False" HorizontalAlignment="Center" VerticalAlignment="Bottom" Margin="10"
              Background="#D0202020" CornerRadius="4" Padding="8,3">
        <TextBlock x:Name="AxlSizeText" Foreground="White" FontSize="11"/>
      </Border>
    </Panel>
    </Grid>
  </DockPanel>
</UserControl>`;
}
