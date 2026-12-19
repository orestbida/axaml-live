#!/bin/bash
# Builds everything the extension package needs (Release): the VS Code extension, the language server and
# the solution parser, the designer helper for the preview's select mode and the native preview window host. Run from the repository root; then package with: cd src/AxamlLive && npx vsce package
set -e

cd ./src/AxamlLive
npm ci
npm run compile
cd ..

rm -rf AxamlLive/avaloniaServer AxamlLive/solutionParserTool AxamlLive/designerHook AxamlLive/nativeHost

# Language server
dotnet build AvaloniaLSP/AvaloniaLanguageServer/AvaloniaLanguageServer.csproj -c Release /property:GenerateFullPaths=true --output AxamlLive/avaloniaServer

# Solution parser
dotnet build SolutionParser/SolutionParser.csproj -c Release /property:GenerateFullPaths=true --output AxamlLive/solutionParserTool

# Select mode helper, loaded into the designer process (.NET startup hook)
dotnet build DesignerHook/AxamlLive.DesignerHook.csproj -c Release /property:GenerateFullPaths=true --output AxamlLive/designerHook

# Native preview window: the previewed view in a real Avalonia window (started with the app's runtime, like the designer)
dotnet build NativeHost/AxamlLive.NativeHost.csproj -c Release /property:GenerateFullPaths=true --output AxamlLive/nativeHost

echo "Build finished."
