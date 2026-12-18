using AvaloniaLanguageServer.Services;
using OmniSharp.Extensions.LanguageServer.Protocol;
using Xunit;

namespace AvaloniaLanguageServer.Tests;

public sealed class AxamlFilesTests : IDisposable {
    readonly string _root = Path.Combine(Path.GetTempPath(), "axaml-live-tests", Guid.NewGuid().ToString("N"));

    string Write(string relative, string text = "<UserControl />") {
        var path = Path.Combine(_root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, text);
        return path;
    }

    [Fact]
    public void Files_of_every_workspace_folder_are_listed_once() {
        Write("App/Views/Main.axaml");
        Write("App/bin/Debug/Copy.axaml"); // build output is skipped
        Write("Shared/Themes/Colors.axaml", "<ResourceDictionary><Color x:Key=\"Accent\">Red</Color></ResourceDictionary>");
        Write("Shared/Nested/Inner.axaml");
        var roots = new[] { Path.Combine(_root, "App"), Path.Combine(_root, "Shared"), Path.Combine(_root, "Shared", "Nested"), Path.Combine(_root, "Missing") };

        var names = AxamlFiles.All(roots, new BufferService()).Select(f => f.Name).OrderBy(n => n).ToArray();

        Assert.Equal(new[] { "Colors.axaml", "Inner.axaml", "Main.axaml" }, names);
    }

    [Fact]
    public void The_open_editor_text_wins_and_the_current_file_is_left_out() {
        var main = Write("App/Main.axaml", "<on disk/>");
        var other = Write("App/Other.axaml", "<on disk/>");
        var buffers = new BufferService();
        buffers.Add(DocumentUri.FromFileSystemPath(other), "<edited/>");

        var files = AxamlFiles.All(new[] { Path.Combine(_root, "App") }, buffers, DocumentUri.FromFileSystemPath(main)).ToList();

        Assert.Equal("<edited/>", Assert.Single(files).Text);
    }

    public void Dispose() {
        try {
            Directory.Delete(_root, recursive: true);
        } catch (IOException) {
        }
    }
}
